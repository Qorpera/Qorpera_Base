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
create function pg_temp.nr_report(p_patch jsonb default '{"holdsRules":true}', p_healthy boolean default true, p_checked_ago integer default 0) returns void language sql as $$
	select pg_temp.exit_post(pg_temp.exit_report(p_healthy, p_checked_ago, case when p_healthy then 0 else 1 end, 0, p_patch))::text::void
$$;
create function pg_temp.nr_saved(p_ago integer) returns void language sql as $$
	update public.qorpera_company_network_rules set updated_at = clock_timestamp() - make_interval(secs => p_ago)
$$;

do $$
begin
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('1: without a file there is nothing to hold', pg_temp.nr_reads(), 'not held by these hosts no file');
	perform pg_temp.base_commit(pg_temp.base_owner(), 'network-rules', jsonb_build_array('{"op":"mkdir","path":"QorperaOS/rules"}'::jsonb, pg_temp.base_write('QorperaOS/rules/network.toml', 'network-rules', E'mode = "only-listed"\nallow = ["github.com"]\n', '{"kind":"network-rules","mode":"only-listed","block":[],"allow":["github.com"]}')));
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_company_network_rules where mode = 'only-listed'), '1: the file is saved');
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('2: a check from before the hosts can have read it says: soon', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_saved(15);
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('2: nor after fifteen seconds', pg_temp.nr_reads(), 'soon');
	perform pg_temp.nr_saved(25);
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('3: a check after that holds it', pg_temp.nr_reads(), 'held');
	perform pg_temp.nr_is('3: a member, a viewer and an admin read it as well', concat_ws(', ', pg_temp.nr_reads('92400000-0000-4000-8000-000000000002'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000003'), pg_temp.nr_reads('92400000-0000-4000-8000-000000000004')), 'held, held, held');
	perform pg_temp.nr_is('3: and nobody from outside', pg_temp.nr_reads('92400000-0000-4000-8000-000000000005'), '42501');
	perform pg_temp.nr_report('{}');
	perform pg_temp.nr_is('4: an exit that does not say that it holds them does not, however healthy', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report('{"holdsRules":false}');
	perform pg_temp.nr_is('4: nor one that says no', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report('{"holdsRules":true}', false);
	perform pg_temp.nr_is('5: nor an unhealthy one', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_saved(300);
	perform pg_temp.nr_report('{"holdsRules":true}', true, 61);
	perform pg_temp.nr_is('5: nor one whose check is a minute old', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('6: and then it does again', pg_temp.nr_reads(), 'held');
	update public.qorpera_runtime_node_agent_exit set observed_at = observed_at - interval '61 seconds';
	perform pg_temp.nr_is('6: until it falls silent', pg_temp.nr_reads(), 'not held');
	perform pg_temp.nr_is('7: a word that is no yes and no no is refused', pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"holdsRules":"yes"}')), '22023');
	perform pg_temp.nr_is('7: and a word nobody knows, too', pg_temp.exit_refusal(pg_temp.exit_report(true, 0, 0, 0, '{"holdsRules":true,"more":1}')), '22023');
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('7: placement goes by health alone, as before', pg_temp.exit_ready()::text, 'true');
end $$;

do $$
declare v_other constant uuid := '89600000-0000-4000-8000-000000000011';
begin
	insert into public.qorpera_runtime_nodes select (jsonb_populate_record(null::public.qorpera_runtime_nodes, to_jsonb(node) || jsonb_build_object('id', v_other, 'machine_id_sha256', repeat('9', 64), 'label', 'another-host'))).*
		from public.qorpera_runtime_nodes as node where node.id = '89600000-0000-4000-8000-000000000010';
	perform pg_temp.nr_report();
	perform pg_temp.nr_is('8: one host that says nothing is enough for no', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_nodes set enabled = false where id = v_other;
	perform pg_temp.nr_is('8: one that is switched off and silent does not count', pg_temp.nr_reads(), 'held');
	insert into public.qorpera_runtime_node_agent_exit(node_id, observation_id, observed_at, checked_at, healthy, problem_count)
		values (v_other, extensions.gen_random_uuid(), clock_timestamp(), clock_timestamp(), true, 0);
	perform pg_temp.nr_is('8: one that is switched off and still reports does', pg_temp.nr_reads(), 'not held');
	update public.qorpera_runtime_nodes set enabled = false;
	delete from public.qorpera_runtime_node_agent_exit;
	perform pg_temp.nr_is('9: and no host at all holds nothing', pg_temp.nr_reads(), 'not held');
end $$;
rollback;
