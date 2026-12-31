set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_decide_yes()') is null then
		raise exception '20261001010000 needs 20261001007000'; end if;
end $$;

create function public.qorpera_surface_repository_of(p_key text) returns text
language sql immutable set search_path = '' as $$
	select lower(nullif(split_part(p_key, '/', 1), '') || '/' || nullif(split_part(p_key, '/', 2), ''))
$$;

create function public.qorpera_surface_lock_repositories(p_profile_id uuid, variadic p_keys text[]) returns void
language plpgsql set search_path = '' as $$
declare v_repository text;
begin
	for v_repository in
		select distinct public.qorpera_surface_repository_of(key) from unnest(p_keys) as key
		where public.qorpera_surface_repository_of(key) is not null order by 1
	loop
		perform pg_advisory_xact_lock(hashtextextended(p_profile_id::text || ':surface-repo:' || v_repository, 0));
	end loop;
end $$;
comment on function public.qorpera_surface_lock_repositories(uuid, text[]) is
	'20261001010000: the lock of a company''s repositories, the one a coding session''s start takes too. Whoever makes an Interface '
	'wait or binds it takes it before any row of an Interface, its sessions or its jobs.';

create function public.qorpera_surface_lock_its_repositories(p_profile_id uuid, p_surface_id uuid, variadic p_keys text[] default '{}') returns void
language plpgsql set search_path = '' as $$
declare v_key text;
begin
	for v_try in 1 .. 2 loop
		select repository_key into v_key from public.qorpera_surfaces where id = p_surface_id;
		begin
			perform public.qorpera_surface_lock_repositories(p_profile_id, variadic p_keys || v_key);
			if v_key is not distinct from (select repository_key from public.qorpera_surfaces where id = p_surface_id) then return; end if;
			raise exception 'This Interface has just moved to another repository. Try again.' using errcode = '40001';
		exception when serialization_failure then
			if v_try = 2 then raise; end if;
		end;
	end loop;
end $$;
comment on function public.qorpera_surface_lock_its_repositories(uuid, uuid, text[]) is
	'20261001010000: the locks of the given repositories and of the one an Interface uses now. When it moved while this waited, the '
	'locks are let go and taken once more.';

create function public.qorpera_surface_lock_siblings(p_profile_id uuid, p_surface_id uuid, p_key text) returns void
language plpgsql set search_path = '' as $$
begin
	perform 1 from public.qorpera_surfaces as other
	where other.profile_id = p_profile_id and other.id <> p_surface_id and other.source_kind = 'code_repo'
		and public.qorpera_surface_repository_of(other.repository_key) = public.qorpera_surface_repository_of(p_key)
		and other.status <> 'archived' and other.applies_directly
	order by other.id for no key update;
end $$;
comment on function public.qorpera_surface_lock_siblings(uuid, uuid, text) is
	'20261001010000: the rows that begin to wait with an Interface, taken before the row of the repository, as a landing takes its own.';

create or replace function public.qorpera_surface_decide_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
	v_repository text := case when new.source_kind = 'code_repo' and new.status <> 'archived'
		then public.qorpera_surface_repository_of(new.repository_key) end;
	v_before boolean := tg_op = 'INSERT' or old.applies_directly;
begin
	new.applies_directly := v_before
		and public.qorpera_surface_is_direct_apply(new.archetype, new.source_kind, new.surface_kind, new.slug, new.icon);
	if v_repository is not null and (tg_op = 'INSERT' or new.applies_directly is distinct from old.applies_directly
		or old.status = 'archived' or v_repository is distinct from public.qorpera_surface_repository_of(old.repository_key)) then
		perform public.qorpera_surface_lock_repositories(new.profile_id, v_repository);
		new.applies_directly := new.applies_directly and not exists (
			select 1 from public.qorpera_surfaces as other
			where other.profile_id = new.profile_id and other.id <> new.id and other.source_kind = 'code_repo'
				and public.qorpera_surface_repository_of(other.repository_key) = v_repository
				and other.status <> 'archived' and not other.applies_directly);
		if not new.applies_directly then
			perform public.qorpera_surface_lock_siblings(new.profile_id, new.id, v_repository); end if;
	end if;
	return new;
end $$;

create function public.qorpera_surface_share_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_surfaces as other set applies_directly = false
	where other.profile_id = new.profile_id and other.id <> new.id and other.source_kind = 'code_repo'
		and public.qorpera_surface_repository_of(other.repository_key) = public.qorpera_surface_repository_of(new.repository_key)
		and other.status <> 'archived' and other.applies_directly;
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
		and public.qorpera_surface_repository_of(other.repository_key) = public.qorpera_surface_repository_of(surface.repository_key)
		and other.status <> 'archived' and not other.applies_directly);

revoke all on function public.qorpera_surface_repository_of(text), public.qorpera_surface_lock_repositories(uuid, text[]),
	public.qorpera_surface_lock_its_repositories(uuid, uuid, text[]), public.qorpera_surface_lock_siblings(uuid, uuid, text),
	public.qorpera_surface_share_yes()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)',
			E'\t\t\tif (coalesce((v_job.payload ->> ''autoPublish'')::boolean, false)\n',
$new$			if ((coalesce((v_job.payload ->> 'autoPublish')::boolean, false)
						and not coalesce((v_job.payload ->> 'directApply')::boolean, false)
						and not (v_job.payload ? 'reconciliationId' and exists (
							select 1 from public.qorpera_surface_changes as change
							join public.qorpera_surface_sessions as author on author.id = change.session_id
							where change.id = any(v_change_ids) and author.applies_directly)))
$new$],
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)',
$old$				if v_rec.id is not null and v_rec.status in ('queued', 'running')
					and v_direct_apply_job and v_surface.source_kind = 'code_repo' then
					update public.qorpera_surface_reconciliations
					set auto_publish_after = true, updated_at = clock_timestamp()
					where id = v_rec.id;
				end if;
$old$, ''],
		array['public.qorpera_bind_surface_repository(uuid,text,text,text)',
			E'\tperform 1\n\tfrom public.qorpera_surface_jobs j\n',
			E'\tperform public.qorpera_surface_lock_its_repositories(v_profile_id, p_surface_id, v_repo_key);\n'
			'\n\tperform 1\n\tfrom public.qorpera_surface_jobs j\n'],
		array['public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)',
			E'\tperform 1 from public.qorpera_surface_jobs\n',
			E'\tperform public.qorpera_surface_lock_its_repositories(v_profile, p_surface_id, p_repository_key);\n'
			'\tperform 1 from public.qorpera_surface_jobs\n'],
		array['public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)',
			E'\tselect * into v_repository from public.qorpera_code_repositories r\n',
			E'\tperform public.qorpera_surface_lock_siblings(v_profile, p_surface_id, p_repository_key);\n'
			'\tselect * into v_repository from public.qorpera_code_repositories r\n'],
		array['public.qorpera_set_surface_figure(uuid,text)',
			E'\tselect * into v_surface from public.qorpera_surfaces where id = p_surface_id for update;\n',
			E'\tselect * into v_surface from public.qorpera_surfaces where id = p_surface_id;\n'
			'\tif v_surface.id is not null then\n'
			'\t\tperform public.qorpera_assert_surface_member(v_surface.profile_id, true);\n'
			'\t\tperform public.qorpera_surface_lock_its_repositories(v_surface.profile_id, v_surface.id);\n'
			'\tend if;\n'
			'\tselect * into v_surface from public.qorpera_surfaces where id = p_surface_id for update;\n'],
		array['public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)',
			E'\tif p_source_kind = ''code_repo'' or p_archetype = ''live_build'' then\n',
			E'\tperform public.qorpera_surface_lock_its_repositories(p_company_id,\n'
			'\t\t(select id from public.qorpera_surfaces where profile_id = p_company_id and slug = v_slug), v_repo_key);\n'
			'\tif p_source_kind = ''code_repo'' or p_archetype = ''live_build'' then\n']];
	v_before jsonb;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		select to_jsonb(p) - 'prosrc' into v_before from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure;
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001010000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_before is distinct from (select to_jsonb(p) - 'prosrc' from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure) then
			raise exception '20261001010000 changed more than the body of %', v_patches[v_i][1]; end if;
	end loop;
end $$;
