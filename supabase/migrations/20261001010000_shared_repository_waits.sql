set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_decide_yes()') is null then
		raise exception '20261001010000 needs 20261001007000'; end if;
end $$;

alter table public.qorpera_code_changes add column said_yes boolean;
comment on column public.qorpera_code_changes.said_yes is
	'20261001010000: a member said yes to this movement of main in an Interface: an approval, an undo or a step back or forward. '
	'Null for everything else, which qorpera_surface_outside_changes shows at the next approval.';

create or replace function public.qorpera_surface_decide_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	new.applies_directly := (tg_op = 'INSERT' or old.applies_directly)
		and public.qorpera_surface_is_direct_apply(new.archetype, new.source_kind, new.surface_kind, new.slug, new.icon);
	if new.source_kind = 'code_repo' and new.repository_key is not null and new.status <> 'archived' then
		perform pg_advisory_xact_lock(hashtextextended(new.profile_id::text || ':surface-repo:' || lower(new.repository_key), 0));
		new.applies_directly := new.applies_directly and not exists (
			select 1 from public.qorpera_surfaces as other
			where other.profile_id = new.profile_id and other.id <> new.id and other.source_kind = 'code_repo'
				and lower(other.repository_key) = lower(new.repository_key) and other.status <> 'archived' and not other.applies_directly);
	end if;
	return new;
end $$;

create function public.qorpera_surface_share_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_surfaces as other set applies_directly = false
	where other.profile_id = new.profile_id and other.id <> new.id and other.source_kind = 'code_repo'
		and lower(other.repository_key) = lower(new.repository_key) and other.status <> 'archived' and other.applies_directly;
	return null;
end $$;

drop trigger qorpera_surface_decide_yes on public.qorpera_surfaces;
create trigger qorpera_surface_decide_yes
	before insert or update of archetype, source_kind, surface_kind, slug, icon, repository_key, status on public.qorpera_surfaces
	for each row execute function public.qorpera_surface_decide_yes();
create trigger qorpera_surface_share_yes
	after insert or update of archetype, source_kind, surface_kind, slug, icon, repository_key, status on public.qorpera_surfaces
	for each row when (new.source_kind = 'code_repo' and new.repository_key is not null and new.status <> 'archived'
		and not new.applies_directly)
	execute function public.qorpera_surface_share_yes();

update public.qorpera_surfaces as surface set applies_directly = false
where surface.applies_directly and surface.source_kind = 'code_repo' and surface.status <> 'archived' and exists (
	select 1 from public.qorpera_surfaces as other
	where other.profile_id = surface.profile_id and other.id <> surface.id and other.source_kind = 'code_repo'
		and lower(other.repository_key) = lower(surface.repository_key) and other.status <> 'archived' and not other.applies_directly);

create function public.qorpera_surface_moved_main(p_job public.qorpera_surface_jobs, p_environment_id uuid, p_owner text, p_name text,
	p_before text, p_after text)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_n integer := public.qorpera_code_change_found(p_environment_id, p_owner, p_name, p_before, p_after);
begin
	update public.qorpera_code_changes as moved
	set said_yes = nullif(p_job.kind <> 'land_change' or not coalesce((p_job.payload ->> 'directApply')::boolean, false), false),
		title = coalesce((
			select left(string_agg(btrim(change.title), ', ' order by change.seq), 100) from public.qorpera_surface_changes as change
			where p_job.kind = 'land_change' and btrim(change.title) <> ''
				and p_job.payload -> 'changeIds' ? change.id::text), moved.title)
	where moved.environment_id = p_environment_id and moved.owner = p_owner and moved.name = p_name and moved.n = v_n;
end $$;

create function public.qorpera_surface_outside_changes(p_surface public.qorpera_surfaces) returns jsonb
language sql stable security definer set search_path = '' as $$
	with main as (
		select change.* from public.qorpera_company_cofounders as cofounder
		join public.qorpera_code_repositories as repository on repository.environment_id = cofounder.environment_id
			and lower(repository.owner || '/' || repository.name) = lower(p_surface.repository_key)
		join public.qorpera_code_changes as change on change.environment_id = repository.environment_id
			and change.owner = repository.owner and change.name = repository.name
		where cofounder.profile_id = p_surface.profile_id
	), published as (
		select coalesce(max(main.n) filter (where main.main_after = p_surface.published_head_sha),
			min(main.n) filter (where main.main_before = p_surface.published_head_sha) - 1, 0) as n
		from main
	), outside as (
		select main.n, main.title from main, published
		where main.n > published.n and main.state = 'landed' and main.said_yes is not true and main.kind <> 'import'
			and (main.kind <> 'undo' or exists (select 1 from unnest(main.undoes) as gone(n) where gone.n <= published.n))
	)
	select jsonb_build_object('count', count(*), 'titles',
		(select jsonb_agg(newest.title order by newest.n desc) from (select * from outside order by n desc limit 5) as newest))
	from outside having count(*) > 0
$$;

revoke all on function public.qorpera_surface_share_yes(),
	public.qorpera_surface_moved_main(public.qorpera_surface_jobs, uuid, text, text, text, text),
	public.qorpera_surface_outside_changes(public.qorpera_surfaces)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', '3',
			'perform public.qorpera_code_change_found(', 'perform public.qorpera_surface_moved_main(v_job, '],
		array['public.qorpera_surface_summary_json(public.qorpera_surfaces)', '1',
			'''history'', public.qorpera_surface_history_json(p_surface),',
			'''history'', public.qorpera_surface_history_json(p_surface),'
			' ''outsideChanges'', case when p_surface.source_kind = ''code_repo'' and not p_surface.applies_directly'
			' then public.qorpera_surface_outside_changes(p_surface) end,']];
	v_before jsonb;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		select to_jsonb(p) - 'prosrc' into v_before from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure;
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][3], ''))) / length(v_patches[v_i][3]);
		if v_count <> v_patches[v_i][2]::integer then
			raise exception '20261001010000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][3], v_patches[v_i][4]);
		if v_before is distinct from (select to_jsonb(p) - 'prosrc' from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure) then
			raise exception '20261001010000 changed more than the body of %', v_patches[v_i][1]; end if;
	end loop;
end $$;
