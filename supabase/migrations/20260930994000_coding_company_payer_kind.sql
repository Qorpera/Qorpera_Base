create function pg_temp.coding_company_payer_patch(p_proc regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_src text := pg_get_functiondef(p_proc);
	v_i integer;
	v_old text;
begin
	for v_i in 1..array_length(p_pairs, 1) by 2 loop
		v_old := p_pairs[v_i];
		if length(v_src) - length(replace(v_src, v_old, '')) <> length(v_old) then
			raise exception 'Expected one anchor in %: %', p_proc, left(v_old, 120);
		end if;
		v_src := replace(v_src, v_old, p_pairs[v_i + 1]);
	end loop;
	execute v_src;
end $$;

select pg_temp.coding_company_payer_patch(
	'public.qorpera_surface_resolve_coding_provider_binding(uuid,uuid,boolean,text)'::regprocedure,
	array[
$old$	v_seed text;
begin$old$,
$new$	v_seed text;
	v_company_kind text;
begin$new$,
$old$	select c.id, v.version, coalesce(v.allow_autonomous, false)
	into v_conn_id, v_conn_ver, v_allow_auto$old$,
$new$	select c.id, v.version, coalesce(v.allow_autonomous, false),
		case v.authentication_mode when 'api_key' then 'company_api_billing' else 'company_service_account' end
	into v_conn_id, v_conn_ver, v_allow_auto, v_company_kind$new$,
$old$		and sponsor.sponsor_kind = 'company_connection'$old$,
$new$		and sponsor.sponsor_kind <> 'member_connection'$new$,
$old$		elsif v_binding.status <> 'active' then$old$,
$new$		elsif v_binding.status <> 'active' or exists (
			-- WHY: The client id is predictable, so a member can hold it first with their own login.
			select 1 from public.qorpera_execution_sponsor_versions latest
			where latest.binding_id = v_binding.id
				and latest.version = (
					select max(later.version) from public.qorpera_execution_sponsor_versions later
					where later.binding_id = v_binding.id
				)
				and (latest.sponsor_kind = 'member_connection' or latest.provider_connection_id <> v_conn_id)
		) then$new$,
$old$coalesce(v_sponsor.version, 0) + 1, 'company_connection', v_conn_id,$old$,
$new$coalesce(v_sponsor.version, 0) + 1, v_company_kind, v_conn_id,$new$
	]
);
