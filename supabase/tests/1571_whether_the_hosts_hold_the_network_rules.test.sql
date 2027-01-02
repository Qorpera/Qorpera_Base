-- @fixture 896_runtime_node_agent_exit_health.test.sql until "select pg_temp.base_assert(not pg_temp.exit_ready(), 'A node that never"
reset role;
create function pg_temp.nr_reads(p_user text default '92400000-0000-4000-8000-000000000001') returns text language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user::uuid);
	set local role authenticated;
	v := public.qorpera_read_network_rules_state('92400000-0000-4000-8000-000000000010');
	reset role;
	perform pg_temp.base_claims('service_role');
	return concat_ws(' ', case when (v ->> 'held')::boolean then 'held' when (v ->> 'soon')::boolean then 'soon' else 'not held' end, case when (v ->> 'hosts')::boolean <> ((v ->> 'held')::boolean or (v ->> 'soon')::boolean) then 'by these hosts' end, case when v ->> 'version' is null then 'no file' end);
exception when others then
	reset role;
	perform pg_temp.base_claims('service_role');
	return sqlstate;
end $$;
create function pg_temp.nr_is(p_says text, p_is text, p_should text) returns void language sql as $$
	select pg_temp.base_assert(p_is is not distinct from p_should, p_says || ': ' || coalesce(p_is, 'nothing') || ' instead of ' || p_should)
$$;
create function pg_temp.nr_report(p_held_ago integer default 0, p_healthy boolean default true, p_checked_ago integer default 0) returns void language sql as $$
	select pg_temp.exit_post(pg_temp.exit_report(p_healthy, p_checked_ago, case when p_healthy then 0 else 1 end, 0,
		jsonb_build_object('rulesHeldAt', pg_temp.ms(clock_timestamp() - make_interval(secs => p_held_ago)))))::text::void
$$;
create function pg_temp.nr_saved(p_ago integer) returns void language sql as $$
	update public.qorpera_company_network_rules set updated_at = clock_timestamp() - make_interval(secs => p_ago)
$$;

do $$
begin
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('1: without a file there is nothing to hold', pg_temp.nr_reads(), 'not held by these hosts no file');
	perform pg_temp.base_commit(pg_temp.base_owner(), 'network-rules', jsonb_build_array('{"op":"mkdir","path":"QorperaOS/rules"}'::jsonb,
		pg_temp.base_write('QorperaOS/rules/network.toml', 'network-rules', E'mode = "only-listed"\nallow = ["github.com"]\n', '{"kind":"network-rules","mode":"only-listed","block":[],"allow":["github.com"]}')));
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_company_network_rules where mode = 'only-listed'), '1: the file is saved');
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('2: what was held at the moment of the save is not yet this one', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_saved(4);
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('2: nor four seconds later, for two clocks differ', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_saved(7);
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('3: after that it is', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_is('3: a member, a viewer and an admin read it as well', concat_ws(', ', pg_temp.nr_reads('92400000-0000-4000-8000-000000000002'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000003'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000004')), 'held, held, held');
	perform pg_temp.nr_is('3: and nobody from outside', pg_temp.nr_reads('92400000-0000-4000-8000-000000000005'), '42501');
	perform pg_temp.nr_saved(300);
	perform pg_temp.nr_report(200);
	perform pg_temp.nr_is('4: what was in force three minutes ago still is, though nobody has read the rules since', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_saved(100);
	perform pg_temp.nr_is('4: and a newer one is not', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_saved(300);
	perform pg_temp.exit_post(pg_temp.exit_report(true, 0, 0));
	perform pg_temp.nr_is('5: an exit that says nothing of rules holds none, however healthy', pg_temp.nr_reads(), 'not held');
	perform pg_temp.exit_post(pg_temp.exit_report(true, 0, 0, 0, '{"rulesHeldAt":null}'));
	perform pg_temp.nr_is('5: nor one that says: none', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report(0, false);
	perform pg_temp.nr_is('6: nor an unhealthy one', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report(0, true, 61);
	perform pg_temp.nr_is('6: nor one whose check is a minute old', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('7: and then it does again', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_agent_exit set observed_at = observed_at - interval '61 seconds';
	perform pg_temp.nr_is('7: until it falls silent', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report(-3600);
	perform pg_temp.nr_saved(-60);
	perform pg_temp.nr_is('8: a host whose clock runs ahead vouches for nothing that is saved after its report', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_is('8: what is no time is refused', pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"rulesHeldAt":"now"}')) || ', ' || pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"rulesHeldAt":true}')), '22023, 22023');
	perform pg_temp.nr_is('8: and a word nobody knows, too', pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"rulesHeldAt":null,"more":1}')), '22023');
	perform pg_temp.exit_post(pg_temp.exit_report(true, 0, 0));
	perform pg_temp.nr_is('8: placement goes by health alone, as before', pg_temp.exit_ready()::text, 'true');
end $$;

do $$
declare
	v_host constant uuid := '89600000-0000-4000-8000-000000000010'; v_other constant uuid := '89600000-0000-4000-8000-000000000011';
	v_company constant uuid := '92400000-0000-4000-8000-000000000010'; v_machine constant uuid := extensions.gen_random_uuid(); v_kind text;
begin
	insert into public.qorpera_runtime_nodes select (jsonb_populate_record(null::public.qorpera_runtime_nodes, to_jsonb(node) || jsonb_build_object('id', v_other, 'machine_id_sha256', repeat('9', 64), 'label', 'another-host'))).*
		from public.qorpera_runtime_nodes as node where node.id = v_host;
	perform pg_temp.nr_saved(300);
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('9: one host that says nothing is enough for no', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_nodes set enabled = false where id = v_other;
	perform pg_temp.nr_is('9: one that is switched off does not count', pg_temp.nr_reads(), 'held');
	set local session_replication_role = replica;
	insert into public.qorpera_runtime_machine_allocations select (jsonb_populate_record(null::public.qorpera_runtime_machine_allocations, jsonb_build_object('id', v_machine, 'profile_id', v_company, 'coding_machine_id', v_machine,
		'provider_adapter', 'coding', 'instance_sha256', repeat('a', 64), 'reserved_at', clock_timestamp()))).*;
	insert into public.qorpera_runtime_node_demands(allocation_id, node_id, provider_kind, provider_id, policy_sha256, cpu_millis, memory_bytes, reserved_at, suspended_at)
		values (v_machine, v_other, 'coding', 'coding', repeat('b', 64), 1000, 1073741824, clock_timestamp(), clock_timestamp());
	set local session_replication_role = origin;
	perform pg_temp.nr_is('10: unless a machine of the company is asleep on it', pg_temp.nr_reads(), 'not held');
	set local session_replication_role = replica;
	foreach v_kind in array array['native', 'login'] loop
		update public.qorpera_runtime_node_demands set provider_kind = v_kind, suspended_at = null where allocation_id = v_machine;
		perform pg_temp.nr_is('10: what does not go through the exit counts for nothing: ' || v_kind, pg_temp.nr_reads(), 'held');
	end loop;
	update public.qorpera_runtime_node_demands set provider_kind = 'machine', released_at = clock_timestamp() where allocation_id = v_machine;
	perform pg_temp.nr_is('10: nor a machine that is gone', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_demands set released_at = null where allocation_id = v_machine;
	perform pg_temp.nr_is('10: one that is there does', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_machine_allocations set profile_id = extensions.gen_random_uuid() where id = v_machine;
	perform pg_temp.nr_is('10: and another company''s does not', pg_temp.nr_reads(), 'held');
	set local session_replication_role = origin;
	update public.qorpera_runtime_nodes set enabled = false;
	perform pg_temp.nr_is('11: and no host at all holds nothing', pg_temp.nr_reads(), 'not held');
end $$;
rollback;
