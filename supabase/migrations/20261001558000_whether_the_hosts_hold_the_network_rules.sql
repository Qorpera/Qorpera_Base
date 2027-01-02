set local lock_timeout = '3s';

alter table public.qorpera_runtime_node_agent_exit add column rules_held_at timestamptz check (rules_held_at is null or isfinite(rules_held_at));
comment on column public.qorpera_runtime_node_agent_exit.rules_held_at is
	'Every company''s network rules (QorperaOS/rules/network.toml) that were saved by then are in force on this host. Null: the exit does not say that it holds any, and may ignore them.';

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_assert_runtime_node_agent_exit(jsonb)', $patch$public.qorpera_node_health_object(p_value, array[$patch$, $patch$public.qorpera_node_health_object(p_value - 'rulesHeldAt', array[$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$checked_at, healthy, problem_count)
		values ($patch$, $patch$checked_at, healthy, problem_count, rules_held_at)
		values ($patch$],
		-- WHY: a host whose clock runs ahead must not vouch for what is saved after its report.
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$(p_observation->>'problemCount')::integer)
		on conflict$patch$, $patch$(p_observation->>'problemCount')::integer,
			case when p_observation->'rulesHeldAt' <> 'null'::jsonb then least(public.qorpera_node_health_time(p_observation->'rulesHeldAt'), v_at) end)
		on conflict$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$problem_count = excluded.problem_count,$patch$, $patch$problem_count = excluded.problem_count, rules_held_at = excluded.rules_held_at,$patch$]];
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
declare v_now constant timestamptz := clock_timestamp(); v_rules public.qorpera_company_network_rules%rowtype; v_hold boolean; v_held_at timestamptz; v_held boolean;
begin
	perform public.qorpera_assert_surface_member(p_profile_id, false);
	select rules.* into v_rules from public.qorpera_company_network_rules as rules where rules.profile_id = p_profile_id order by rules.updated_at desc, rules.environment_id limit 1;
	-- WHY: a machine asleep on a host that is switched off wakes there, so that host counts for its company.
	select coalesce(bool_and(coalesce(report.healthy and report.rules_held_at is not null and report.observed_at > v_now - interval '60 seconds' and report.checked_at > v_now - interval '60 seconds', false)), false),
			min(report.rules_held_at)
		into v_hold, v_held_at
	from public.qorpera_runtime_nodes as node left join public.qorpera_runtime_node_agent_exit as report on report.node_id = node.id
	where node.enabled or exists (select 1 from public.qorpera_runtime_node_demands as demand join public.qorpera_runtime_machine_allocations as machine on machine.id = demand.allocation_id
		where demand.node_id = node.id and demand.reserved_at is not null and demand.released_at is null and demand.provider_kind in ('office', 'coding', 'machine') and machine.profile_id = p_profile_id);
	v_held := coalesce(v_hold and v_held_at >= v_rules.updated_at + interval '5 seconds', false);
	return jsonb_build_object('schema', 'qorpera.network-rules-state/v1', 'version', v_rules.folder_path_version, 'hosts', v_hold, 'held', v_held,
		'soon', v_hold and v_rules.updated_at is not null and not v_held);
end $$;
revoke all on function public.qorpera_read_network_rules_state(uuid) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_read_network_rules_state(uuid) to authenticated;
comment on function public.qorpera_read_network_rules_state(uuid) is
	'Whether every host that may run the company''s machines holds such rules at all (hosts), has the company''s saved ones in force (held), or will have them shortly (soon). None is true while one host has not said so itself.';
