set local lock_timeout = '3s';

alter table public.qorpera_runtime_node_agent_exit add column rules_applied jsonb;
comment on column public.qorpera_runtime_node_agent_exit.rules_applied is
	'Each company with a machine on this host, and the version of its network rules (QorperaOS/rules/network.toml) the exit has applied; null beside a company: none yet. A company that is not named has no machine here, and its first one gets no network before its rules are applied; where the database knows a machine of it here, that counts as none yet. Null as a whole: the exit applies no rules, or does not say which.';

create function public.qorpera_agent_exit_rules_applied(p_value jsonb)
returns jsonb language sql immutable set search_path = '' as $$
	select case when jsonb_typeof(p_value) = 'object' and (select count(*) <= 500 and coalesce(bool_and(applied.key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
			and (jsonb_typeof(applied.value) = 'null' or jsonb_typeof(applied.value) = 'string' and applied.value #>> '{}' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')), true) from jsonb_each(p_value) as applied) then p_value end
$$;
revoke all on function public.qorpera_agent_exit_rules_applied(jsonb) from public, anon, authenticated, service_role;

do $do$
declare
	v_patches constant text[][] := array[
		-- WHY: what is wrong in this one key never costs the host its whole report, for a host without one gets no machines.
		array['public.qorpera_assert_runtime_node_agent_exit(jsonb)', $patch$public.qorpera_node_health_object(p_value, array[$patch$, $patch$public.qorpera_node_health_object(p_value - 'rulesApplied', array[$patch$],
		array['public.qorpera_assert_runtime_node_agent_exit(jsonb)', $patch$octet_length(p_value::text) > 4096$patch$, $patch$octet_length((p_value - 'rulesApplied')::text) > 4096$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$checked_at, healthy, problem_count)
		values ($patch$, $patch$checked_at, healthy, problem_count, rules_applied)
		values ($patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$(p_observation->>'problemCount')::integer)
		on conflict$patch$, $patch$(p_observation->>'problemCount')::integer, public.qorpera_agent_exit_rules_applied(p_observation->'rulesApplied'))
		on conflict$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$problem_count = excluded.problem_count,$patch$, $patch$problem_count = excluded.problem_count, rules_applied = excluded.rules_applied,$patch$]];
	v_i integer; v_definition text; v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001558000: % has changed (% places): %', v_patches[v_i][1], v_count, left(v_patches[v_i][2], 90); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

create function public.qorpera_read_network_rules_state(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_now constant timestamptz := clock_timestamp(); v_rules public.qorpera_company_network_rules%rowtype; v_hosts boolean; v_same boolean; v_held boolean;
begin
	perform public.qorpera_assert_surface_member(p_profile_id, false);
	select rules.* into v_rules from public.qorpera_company_network_rules as rules where rules.profile_id = p_profile_id order by rules.updated_at desc, rules.environment_id limit 1;
	-- WHY: a machine asleep on a host that is switched off wakes there, so that host counts for its company. Each comparison is of two times of one clock.
	select coalesce(bool_and(coalesce(report.healthy and report.rules_applied is not null and report.received_at > v_now - interval '60 seconds' and report.checked_at > report.observed_at - interval '60 seconds', false)), false),
			coalesce(bool_and(coalesce(case when report.rules_applied ? p_profile_id::text then report.rules_applied ->> p_profile_id::text = v_rules.folder_path_version::text else not machines.here end, false)), false)
		into v_hosts, v_same
	from public.qorpera_runtime_nodes as node left join public.qorpera_runtime_node_agent_exit as report on report.node_id = node.id
	cross join lateral (select exists (select 1 from public.qorpera_runtime_node_demands as demand join public.qorpera_runtime_machine_allocations as machine on machine.id = demand.allocation_id
		where demand.node_id = node.id and demand.reserved_at is not null and demand.released_at is null and demand.provider_kind in ('office', 'coding', 'machine') and machine.profile_id = p_profile_id) as here) as machines
	where node.enabled or machines.here;
	v_held := v_hosts and v_same and v_rules.folder_path_version is not null;
	return jsonb_build_object('schema', 'qorpera.network-rules-state/v1', 'version', v_rules.folder_path_version, 'hosts', v_hosts, 'held', v_held,
		'soon', coalesce(v_hosts and not v_held and v_rules.updated_at > v_now - interval '60 seconds', false));
end $$;
revoke all on function public.qorpera_read_network_rules_state(uuid) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_read_network_rules_state(uuid) to authenticated;
comment on function public.qorpera_read_network_rules_state(uuid) is
	'Whether every host that may run the company''s machines applies such rules at all (hosts), has exactly the company''s saved ones applied (held), or has had less than a minute to do it (soon). None is true while one host has not said so itself.';
