set local lock_timeout = '3s';

alter table public.qorpera_runtime_node_agent_exit add column holds_rules boolean not null default false;
comment on column public.qorpera_runtime_node_agent_exit.holds_rules is
	'The exit said that it holds each company''s network rules (QorperaOS/rules/network.toml) whenever it is healthy. An exit that does not say so ignores them.';

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_assert_runtime_node_agent_exit(jsonb)', $patch$public.qorpera_node_health_object(p_value, array[$patch$, $patch$public.qorpera_node_health_object(p_value - 'holdsRules', array[$patch$],
		array['public.qorpera_assert_runtime_node_agent_exit(jsonb)', $patch$		or jsonb_typeof(p_value->'healthy') is distinct from 'boolean'$patch$,
			$patch$		or jsonb_typeof(p_value->'healthy') is distinct from 'boolean'
		or (p_value ? 'holdsRules' and jsonb_typeof(p_value->'holdsRules') is distinct from 'boolean')$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$checked_at, healthy, problem_count)
		values ($patch$, $patch$checked_at, healthy, problem_count, holds_rules)
		values ($patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$(p_observation->>'problemCount')::integer)
		on conflict$patch$, $patch$(p_observation->>'problemCount')::integer, coalesce((p_observation->>'holdsRules')::boolean, false))
		on conflict$patch$],
		array['public.qorpera_observe_runtime_node_agent_exit(jsonb)', $patch$problem_count = excluded.problem_count,$patch$, $patch$problem_count = excluded.problem_count, holds_rules = excluded.holds_rules,$patch$]];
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
declare v_now constant timestamptz := clock_timestamp(); v_rules public.qorpera_company_network_rules%rowtype; v_hold boolean; v_checked timestamptz;
begin
	perform public.qorpera_assert_surface_member(p_profile_id, false);
	select rules.* into v_rules from public.qorpera_company_network_rules as rules where rules.profile_id = p_profile_id order by rules.updated_at desc, rules.environment_id limit 1;
	-- WHY: a host that is switched off may still hold machines at work, so it counts for as long as its exit reports.
	select coalesce(bool_and(coalesce(report.healthy and report.holds_rules and report.observed_at > v_now - interval '60 seconds' and report.checked_at > v_now - interval '60 seconds', false)), false), min(report.checked_at)
		into v_hold, v_checked
	from public.qorpera_runtime_nodes as node left join public.qorpera_runtime_node_agent_exit as report on report.node_id = node.id
	where node.enabled or report.observed_at > v_now - interval '1 hour';
	return jsonb_build_object('schema', 'qorpera.network-rules-state/v1', 'version', v_rules.folder_path_version, 'hosts', v_hold,
		'held', v_hold and v_rules.updated_at is not null and v_checked > v_rules.updated_at + interval '20 seconds',
		'soon', v_hold and v_rules.updated_at is not null and v_checked <= v_rules.updated_at + interval '20 seconds');
end $$;
revoke all on function public.qorpera_read_network_rules_state(uuid) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_read_network_rules_state(uuid) to authenticated;
comment on function public.qorpera_read_network_rules_state(uuid) is
	'Whether every host that runs agents holds such rules at all (hosts), holds the company''s saved ones now (held), or will with its next check (soon). None is true while one host has not said so itself.';
