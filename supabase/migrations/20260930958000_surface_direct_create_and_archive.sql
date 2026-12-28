set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_surfaces') is null
		or to_regclass('public.qorpera_native_host_calls') is null
		or to_regclass('public.qorpera_company_cofounders') is null
		or to_regprocedure('public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)') is null
		or to_regprocedure('public.qorpera_surface_remove(uuid,boolean)') is null
		or to_regprocedure('public.qorpera_surface_ensure_site(uuid)') is null
		or to_regprocedure('public.qorpera_surface_summary_json(public.qorpera_surfaces)') is null
		or to_regprocedure('public.qorpera_native_tool_locked_run(jsonb)') is null
		or to_regprocedure('public.qorpera_assert_wake_work_allowed(uuid)') is null
		or to_regprocedure('public.qorpera_run_worker(uuid)') is null
		or to_regprocedure('public.qorpera_ensure_data_surface_on_database_toml()') is null
		or to_regprocedure('public.qorpera_apply_surface_migration(uuid,text[],jsonb,text[])') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null then
		raise exception '20260930958000 requires 20260930859000, 20260930875000, 20260930934000 and 20260930947000';
	end if;
	if to_regprocedure('public.qorpera_native_surface_archive(jsonb,uuid,text)') is not null then
		raise exception '20260930958000 is already applied';
	end if;
end $$;

create temporary table sdca_before as
select p.oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc as p
where p.pronamespace = 'public'::regnamespace
	and p.oid = any(array[
		'public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)'::regprocedure,
		'public.qorpera_ensure_data_surface_on_database_toml()'::regprocedure,
		'public.qorpera_apply_surface_migration(uuid,text[],jsonb,text[])'::regprocedure,
		'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure
	]);

create function pg_temp.sdca_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_i integer := 1;
	v_hits integer;
begin
	if coalesce(array_length(p_pairs, 1), 0) = 0 or array_length(p_pairs, 1) % 2 <> 0 then
		raise exception '20260930958000: invalid replacement pairs for %', p_target;
	end if;
	while v_i <= array_length(p_pairs, 1) loop
		v_hits := (length(v_def) - length(replace(v_def, p_pairs[v_i], ''))) / length(p_pairs[v_i]);
		if v_hits <> 1 then
			raise exception '20260930958000: anchor matched % time(s) in %: %', v_hits, p_target, left(p_pairs[v_i], 120);
		end if;
		v_def := replace(v_def, p_pairs[v_i], p_pairs[v_i + 1]);
		v_i := v_i + 2;
	end loop;
	execute v_def;
end $$;

do $$
declare
	v_row record;
begin
	for v_row in
		select s.id, s.archetype, s.source_kind, s.site_id
		from public.qorpera_surfaces s
		where s.status = 'proposed'
		order by s.profile_id, s.id
	loop
		update public.qorpera_surfaces
		set status = 'active', updated_at = clock_timestamp()
		where id = v_row.id and status = 'proposed';

		if (v_row.archetype = 'live_build' or v_row.source_kind = 'code_repo') and v_row.site_id is null then
			perform public.qorpera_surface_ensure_site(v_row.id);
		end if;
	end loop;
end $$;

do $$
declare
	v_constraint text;
begin
	for v_constraint in
		select c.conname
		from pg_constraint c
		join pg_attribute a
			on a.attrelid = c.conrelid
			and a.attnum = any(c.conkey)
		where c.conrelid = 'public.qorpera_surfaces'::regclass
			and c.contype = 'c'
			and a.attname = 'status'
			and array_length(c.conkey, 1) = 1
	loop
		execute format('alter table public.qorpera_surfaces drop constraint %I', v_constraint);
	end loop;
end $$;

alter table public.qorpera_surfaces
	add constraint qorpera_surfaces_status_check check (status in ('active', 'archived'));

drop function if exists public.qorpera_approve_proposed_surface(uuid);

select pg_temp.sdca_patch(
	'public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)'::regprocedure,
	array[
$old$	v_status text := case when coalesce(p_activate_immediately, false) then 'active' else 'proposed' end;$old$,
$new$	v_status text := 'active';$new$,
$old$		raise exception 'An interface with this slug was deleted; propose it under another slug' using errcode = '55000';$old$,
$new$		raise exception 'An interface with this slug was deleted; create it under another slug' using errcode = '55000';$new$,
$old$	if v_surface.archetype = 'live_build' and v_surface.status = 'active' and v_surface.site_id is null then$old$,
$new$	if (v_surface.archetype = 'live_build' or v_surface.source_kind = 'code_repo') and v_surface.status = 'active' and v_surface.site_id is null then$new$
	]
);

select pg_temp.sdca_patch(
	'public.qorpera_ensure_data_surface_on_database_toml()'::regprocedure,
	array[
$old$	if not exists (
		select 1 from public.qorpera_surfaces s
		where s.profile_id = v_profile_id
			and s.status in ('active', 'proposed')
	) then
		return new;
	end if;
	if exists (
		select 1 from public.qorpera_surfaces s
		where s.profile_id = v_profile_id
			and s.slug = 'data'
			and s.status <> 'proposed'
	) then
		return new;
	end if;
	insert into public.qorpera_surfaces(
		profile_id, slug, title, surface_group, archetype, surface_kind,
		status, icon, source_kind, preview_mode, sort_order, created_by_user_id
	)
	values (
		v_profile_id, 'data', 'Databases', 'operations', 'ops', 'data',
		'active', 'database', 'native_ops', 'none', 130, null
	)
	on conflict (profile_id, slug) do update set
		status = 'active',
		updated_at = clock_timestamp()
	where public.qorpera_surfaces.status = 'proposed'
		and public.qorpera_surfaces.archetype = 'ops'
		and public.qorpera_surfaces.surface_kind = 'data'
		and public.qorpera_surfaces.source_kind = 'native_ops';$old$,
$new$	if not exists (
		select 1 from public.qorpera_surfaces s
		where s.profile_id = v_profile_id
			and s.status = 'active'
	) then
		return new;
	end if;
	if exists (
		select 1 from public.qorpera_surfaces s
		where s.profile_id = v_profile_id
			and s.slug = 'data'
	) then
		return new;
	end if;
	insert into public.qorpera_surfaces(
		profile_id, slug, title, surface_group, archetype, surface_kind,
		status, icon, source_kind, preview_mode, sort_order, created_by_user_id
	)
	values (
		v_profile_id, 'data', 'Databases', 'operations', 'ops', 'data',
		'active', 'database', 'native_ops', 'none', 130, null
	)
	on conflict (profile_id, slug) do nothing;$new$
	]
);

select pg_temp.sdca_patch(
	'public.qorpera_apply_surface_migration(uuid,text[],jsonb,text[])'::regprocedure,
	array[
$old$		on conflict (profile_id, slug) do update set status = 'active', updated_at = clock_timestamp()
		where public.qorpera_surfaces.status = 'proposed';$old$,
$new$		on conflict (profile_id, slug) do nothing;$new$
	]
);

create function public.qorpera_native_surface_archive(
	p_binding jsonb,
	p_surface_id uuid default null,
	p_slug text default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_slug text := lower(nullif(btrim(coalesce(p_slug, '')), ''));
	v_surface public.qorpera_surfaces%rowtype;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	perform public.qorpera_assert_wake_work_allowed(v_run.id);
	if v_run.staff_agent_id is null
		or (public.qorpera_run_worker(v_run.id)).id is not null
		or not exists (
			select 1 from public.qorpera_company_cofounders as cofounder
			where cofounder.profile_id = v_run.profile_id
				and cofounder.staff_agent_id = v_run.staff_agent_id
		) then
		raise exception 'Only the Co-Founder can archive interfaces' using errcode = '42501';
	end if;

	if p_slug is not null and v_slug is null then
		raise exception 'Surface slug must be non-empty when provided' using errcode = '22023';
	end if;
	if p_surface_id is null and v_slug is null then
		raise exception 'Surface archive requires surfaceId or slug' using errcode = '22023';
	end if;

	if p_surface_id is not null and v_slug is not null then
		select * into v_surface
		from public.qorpera_surfaces
		where profile_id = v_run.profile_id and id = p_surface_id and slug = v_slug;
	elsif p_surface_id is not null then
		select * into v_surface
		from public.qorpera_surfaces
		where profile_id = v_run.profile_id and id = p_surface_id;
	else
		select * into v_surface
		from public.qorpera_surfaces
		where profile_id = v_run.profile_id and slug = v_slug;
	end if;

	if v_surface.id is null then
		raise exception 'Surface not found' using errcode = 'P0002';
	end if;

	v_surface := public.qorpera_surface_remove(v_surface.id, true);
	return public.qorpera_surface_summary_json(v_surface);
end $$;

revoke all on function public.qorpera_native_surface_archive(jsonb, uuid, text)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_archive(jsonb, uuid, text)
	to service_role;

insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_surface_archive', 'binding')
on conflict (name) do nothing;

select pg_temp.sdca_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'place_phone_call','read_phone_call',$old$,
		$new$'place_phone_call','read_phone_call','create_surface','archive_surface',$new$
	]
);

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = any(array[
			'public.qorpera_native_surface_archive(jsonb,uuid,text)'::regprocedure
		])
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930958000 function has an API owner: %', v_owner;
		end if;
		execute format('grant select on public.qorpera_surfaces, public.qorpera_company_cofounders to %I', v_owner);
		execute format(
			'grant execute on function public.qorpera_native_tool_locked_run(jsonb), public.qorpera_assert_wake_work_allowed(uuid), public.qorpera_run_worker(uuid), public.qorpera_surface_remove(uuid, boolean), public.qorpera_surface_summary_json(public.qorpera_surfaces) to %I',
			v_owner
		);
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join sdca_before as b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930958000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.sdca_patch(regprocedure, text[]);
