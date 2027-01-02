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
create function pg_temp.nr_company() returns text language sql immutable as $$ select '92400000-0000-4000-8000-000000000010' $$;
create function pg_temp.nr_saved_version() returns text language sql as $$ select folder_path_version::text from public.qorpera_company_network_rules $$;
create function pg_temp.nr_report(p_applied jsonb, p_healthy boolean default true, p_checked_ago integer default 0) returns void language sql as $$
	select pg_temp.exit_post(pg_temp.exit_report(p_healthy, p_checked_ago, case when p_healthy then 0 else 1 end, 0, jsonb_build_object('rulesApplied', p_applied)))::text::void
$$;
create function pg_temp.nr_applies() returns void language sql as $$ select pg_temp.nr_report(jsonb_build_object(pg_temp.nr_company(), pg_temp.nr_saved_version())) $$;
create function pg_temp.nr_saves(p_mode text) returns void language plpgsql as $$
begin
	perform pg_temp.base_commit(pg_temp.base_owner(), 'network-rules-' || p_mode, jsonb_build_array(pg_temp.base_write('QorperaOS/rules/network.toml', 'network-rules', format(E'mode = "%s"\nallow = ["github.com"]\n', p_mode),
		jsonb_build_object('kind', 'network-rules', 'mode', p_mode, 'block', '[]'::jsonb, 'allow', '["github.com"]'::jsonb), pg_temp.base_version('QorperaOS/rules/network.toml'))));
end $$;
create function pg_temp.nr_long_ago() returns void language sql as $$ update public.qorpera_company_network_rules set updated_at = clock_timestamp() - interval '61 seconds' $$;

do $$
declare v_first text;
begin
	perform pg_temp.nr_report('{}');
	perform pg_temp.nr_is('1: without a file there is nothing to hold', pg_temp.nr_reads(), 'not held by these hosts no file');
	perform pg_temp.base_commit(pg_temp.base_owner(), 'rules-folder', '[{"op":"mkdir","path":"QorperaOS/rules"}]');
	perform pg_temp.nr_saves('open');
	v_first := pg_temp.nr_saved_version();
	perform pg_temp.nr_report(jsonb_build_object(pg_temp.nr_company(), null));
	perform pg_temp.nr_is('2: a host that has the company and has applied nothing yet', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_applies();
	perform pg_temp.nr_is('3: exactly the saved version is applied', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_is('3: a member, a viewer and an admin read it as well', concat_ws(', ', pg_temp.nr_reads('92400000-0000-4000-8000-000000000002'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000003'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000004')), 'held, held, held');
	perform pg_temp.nr_is('3: and nobody from outside', pg_temp.nr_reads('92400000-0000-4000-8000-000000000005'), '42501');
	perform pg_temp.nr_saves('only-listed');
	perform pg_temp.nr_is('4: the next save is not held by who holds the one before', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_report(jsonb_build_object(pg_temp.nr_company(), v_first));
	perform pg_temp.nr_is('4: nor after another report that says the same', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_long_ago();
	perform pg_temp.nr_is('4: and after a minute nobody says any more: soon', pg_temp.nr_reads(), 'not held by these hosts');
	perform pg_temp.nr_applies();
	perform pg_temp.nr_is('5: once it is applied it is', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_report('{}');
	perform pg_temp.nr_is('5: a host without a machine of the company is no obstacle', pg_temp.nr_reads(), 'held');
	perform pg_temp.exit_post(pg_temp.exit_report(true, 0, 0));
	perform pg_temp.nr_is('6: an exit that says nothing of rules holds none, however healthy', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report('null');
	perform pg_temp.nr_is('6: nor one that says: none', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report(jsonb_build_object(pg_temp.nr_company(), pg_temp.nr_saved_version()), false);
	perform pg_temp.nr_is('7: nor an unhealthy one', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report(jsonb_build_object(pg_temp.nr_company(), pg_temp.nr_saved_version()), true, 61);
	perform pg_temp.nr_is('7: nor one that has not looked at itself for a minute', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_applies();
	perform pg_temp.nr_is('8: and then it does again', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_agent_exit set received_at = received_at - interval '61 seconds';
	perform pg_temp.nr_is('8: until nothing has come from it for a minute, by the clock here', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_is('8: a word nobody knows is refused, as before', pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"rulesApplied":null,"more":1}')), '22023');
end $$;

do $$
declare v_case record; v_many jsonb; v_five jsonb;
begin
	select jsonb_object_agg(extensions.gen_random_uuid(), extensions.gen_random_uuid()) into v_many from generate_series(1, 501);
	select jsonb_object_agg(one.key, one.value) into v_five from (select * from jsonb_each(v_many) limit 500) as one;
	for v_case in select * from (values ('a list', '[]'::jsonb), ('a word', '"all"'), ('a company that is none', '{"us":null}'), ('a version that is none', jsonb_build_object(pg_temp.nr_company(), 'v1')),
			('a number', jsonb_build_object(pg_temp.nr_company(), 1)), ('more than five hundred', v_many)) as cases(what, applied) loop
		perform pg_temp.nr_applies();
		perform pg_temp.nr_is('9: what can not be read does not cost the host its report: ' || v_case.what, pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, jsonb_build_object('rulesApplied', v_case.applied))) || ', ' || pg_temp.exit_ready(), 'ok, true');
		perform pg_temp.nr_is('9: and counts as no: ' || v_case.what, pg_temp.nr_reads(), 'not held');
	end loop;
	perform pg_temp.nr_report(v_five);
	perform pg_temp.nr_is('9: five hundred are read', pg_temp.nr_reads(), 'held');
end $$;

do $$
declare
	v_host constant uuid := '89600000-0000-4000-8000-000000000010'; v_other constant uuid := '89600000-0000-4000-8000-000000000011';
	v_company constant uuid := '92400000-0000-4000-8000-000000000010'; v_machine constant uuid := extensions.gen_random_uuid(); v_kind text;
begin
	insert into public.qorpera_runtime_nodes select (jsonb_populate_record(null::public.qorpera_runtime_nodes, to_jsonb(node) || jsonb_build_object('id', v_other, 'machine_id_sha256', repeat('9', 64), 'label', 'another-host'))).*
		from public.qorpera_runtime_nodes as node where node.id = v_host;
	perform pg_temp.nr_applies();
	perform pg_temp.nr_is('10: one host that says nothing is enough for no', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_nodes set enabled = false where id = v_other;
	perform pg_temp.nr_is('10: one that is switched off does not count', pg_temp.nr_reads(), 'held');
	set local session_replication_role = replica;
	insert into public.qorpera_runtime_machine_allocations select (jsonb_populate_record(null::public.qorpera_runtime_machine_allocations, jsonb_build_object('id', v_machine, 'profile_id', v_company, 'coding_machine_id', v_machine,
		'provider_adapter', 'coding', 'instance_sha256', repeat('a', 64), 'reserved_at', clock_timestamp()))).*;
	insert into public.qorpera_runtime_node_demands(allocation_id, node_id, provider_kind, provider_id, policy_sha256, cpu_millis, memory_bytes, reserved_at, suspended_at)
		values (v_machine, v_other, 'coding', 'coding', repeat('b', 64), 1000, 1073741824, clock_timestamp(), clock_timestamp());
	set local session_replication_role = origin;
	perform pg_temp.nr_is('11: unless a machine of the company is asleep on it', pg_temp.nr_reads(), 'not held');
	set local session_replication_role = replica;
	foreach v_kind in array array['native', 'login'] loop
		update public.qorpera_runtime_node_demands set provider_kind = v_kind, suspended_at = null where allocation_id = v_machine;
		perform pg_temp.nr_is('11: what does not go through the exit counts for nothing: ' || v_kind, pg_temp.nr_reads(), 'held');
	end loop;
	update public.qorpera_runtime_node_demands set provider_kind = 'machine', released_at = clock_timestamp() where allocation_id = v_machine;
	perform pg_temp.nr_is('11: nor a machine that is gone', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_demands set released_at = null where allocation_id = v_machine;
	perform pg_temp.nr_is('11: one that is there does', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_machine_allocations set profile_id = extensions.gen_random_uuid() where id = v_machine;
	perform pg_temp.nr_is('11: and another company''s does not', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_demands set node_id = v_host where allocation_id = v_machine;
	perform pg_temp.nr_report('{}');
	perform pg_temp.nr_is('12: a host that does not name the company, and has only another one''s machine', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_machine_allocations set profile_id = v_company where id = v_machine;
	perform pg_temp.nr_is('12: not named, though the database knows a machine of it there, is no', pg_temp.nr_reads(), 'not held by these hosts');
	update public.qorpera_runtime_node_demands set suspended_at = clock_timestamp() where allocation_id = v_machine;
	perform pg_temp.nr_is('12: asleep as well', pg_temp.nr_reads(), 'not held by these hosts');
	perform pg_temp.nr_applies();
	perform pg_temp.nr_is('12: once it is named with the saved version it is', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_report('{}');
	update public.qorpera_runtime_node_demands set released_at = clock_timestamp() where allocation_id = v_machine;
	perform pg_temp.nr_is('12: and need not be named once the machine is gone', pg_temp.nr_reads(), 'held');
	set local session_replication_role = origin;
	update public.qorpera_runtime_nodes set enabled = false;
	perform pg_temp.nr_is('13: and no host at all holds nothing', pg_temp.nr_reads(), 'not held');
end $$;
rollback;
