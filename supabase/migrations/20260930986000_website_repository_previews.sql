begin;
set local lock_timeout = '3s';

alter table public.qorpera_surfaces add column website_bound_at timestamptz not null default now();

create table public.qorpera_website_deployments (
	surface_id uuid primary key references public.qorpera_surfaces(id) on delete cascade,
	profile_id uuid not null,
	hook_id uuid not null references public.qorpera_event_hooks(id) on delete cascade,
	address text not null,
	commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$' and commit_sha <> repeat('0', 40)),
	deployed_at timestamptz not null,
	status_id bigint not null check (status_id > 0)
);

alter table public.qorpera_website_deployments enable row level security;
revoke all on public.qorpera_website_deployments from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;

create constraint trigger qorpera_live_hint
	after insert or update or delete on public.qorpera_website_deployments deferrable initially deferred
	for each row execute function public.qorpera_live_hint_internal('surfaces');

create function public.qorpera_website_surface(s public.qorpera_surfaces)
returns boolean language sql immutable set search_path = '' as $$
	select s.archetype = 'live_build' and (
		s.surface_kind is not distinct from 'website' or (
			s.source_kind = 'code_repo'
			and coalesce(s.surface_kind, 'custom') in ('custom', 'members')
			and coalesce(s.icon, '') in ('', 'globe', 'page')
			and coalesce(s.slug, '') !~ '(mobile|ios|android|desktop|dashboard|finance|kpi|metrics|(^|-)(app|portal)(-|$))'
		)
	)
$$;

create function public.qorpera_website_preview_head(s public.qorpera_surfaces)
returns text language sql stable security definer set search_path = '' as $$
	select case
		when r.last_main ~ '^[0-9a-f]{40}$' and r.last_main <> repeat('0', 40) then r.last_main
		when r.main_sha ~ '^[0-9a-f]{40}$' and r.main_sha <> repeat('0', 40) then r.main_sha
		when s.live_head_sha ~ '^[0-9a-f]{40}$' and s.live_head_sha <> repeat('0', 40) then s.live_head_sha
		when r.imported_from ->> 'commit' ~ '^[0-9a-f]{40}$' and r.imported_from ->> 'commit' <> repeat('0', 40)
			then r.imported_from ->> 'commit'
	end
	from public.qorpera_code_repositories r
	join public.qorpera_company_cofounders cof on cof.profile_id = r.profile_id and cof.environment_id = r.environment_id
	where s.status = 'active' and s.source_kind = 'code_repo' and public.qorpera_website_surface(s)
		and s.publish_target in ('github_pr', 'github_push') and s.external_host_url is not null
		and r.profile_id = s.profile_id and r.owner || '/' || r.name = s.repository_key
		and r.archived_at is null and r.imported_from ->> 'kind' = 'github'
		and nullif(btrim(r.imported_from ->> 'repository'), '') is not null
$$;

create function public.qorpera_website_record_deployment()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_payload jsonb;
	v_status jsonb;
	v_deploy jsonb;
	v_time timestamptz;
	v_address text;
	v_surface public.qorpera_surfaces%rowtype;
begin
	v_payload := convert_from(new.body, 'utf8')::jsonb;
	v_status := v_payload -> 'deployment_status';
	v_deploy := v_payload -> 'deployment';
	if v_payload ->> 'action' is distinct from 'created'
		or v_status ->> 'state' is distinct from 'success'
		or coalesce(v_status ->> 'id', '') !~ '^[1-9][0-9]{0,17}$'
		or coalesce(v_status ->> 'created_at', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
		or coalesce(v_deploy ->> 'created_at', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
		or coalesce(v_deploy ->> 'sha', '') !~ '^[0-9a-f]{40}$'
		or v_deploy ->> 'sha' = repeat('0', 40)
		or lower(v_deploy ->> 'environment') is distinct from 'production'
		or lower(coalesce(v_status ->> 'environment', 'production')) <> 'production'
		or coalesce(v_deploy -> 'production_environment', 'true'::jsonb) <> 'true'::jsonb
		or coalesce(v_deploy -> 'transient_environment', 'false'::jsonb) <> 'false'::jsonb then
		return null;
	end if;
	v_time := (v_status ->> 'created_at')::timestamptz;
	if v_time > clock_timestamp() + interval '5 minutes' then return null; end if;
	v_address := regexp_replace(v_status ->> 'environment_url', '^(https://[^/]+)/$', '\1');
	select s.* into strict v_surface
	from public.qorpera_github_autosyncs a
	join public.qorpera_event_hooks h on h.id = a.hook_id and h.profile_id = a.profile_id and h.environment_id = a.environment_id
	join public.qorpera_company_cofounders cof on cof.profile_id = a.profile_id and cof.environment_id = a.environment_id
	join public.qorpera_code_repositories r on r.environment_id = a.environment_id and r.profile_id = a.profile_id
		and r.owner = a.owner and r.name = a.name and lower(r.imported_from ->> 'repository') = lower(a.github_repo)
	join public.qorpera_surfaces s on s.profile_id = r.profile_id and s.repository_key = r.owner || '/' || r.name
	where a.profile_id = new.profile_id and a.hook_id = new.hook_id and a.state = 'on'
		and h.proof = 'github' and h.status = 'active'
		and lower(a.github_repo) = lower(v_payload #>> '{repository,full_name}')
		and s.external_host_url = v_address and public.qorpera_website_preview_head(s) is not null
		and a.branch = s.default_branch
	for share of s;
	if (v_deploy ->> 'created_at')::timestamptz < v_surface.website_bound_at
		or (v_deploy ->> 'created_at')::timestamptz > v_time then return null; end if;
	insert into public.qorpera_website_deployments as d (surface_id, profile_id, hook_id, address, commit_sha, deployed_at, status_id)
	values (v_surface.id, new.profile_id, new.hook_id, v_address, v_deploy ->> 'sha', v_time, (v_status ->> 'id')::bigint)
	on conflict (surface_id) do update set
		hook_id = excluded.hook_id, address = excluded.address, commit_sha = excluded.commit_sha,
		deployed_at = excluded.deployed_at, status_id = excluded.status_id
	where (excluded.deployed_at, excluded.status_id) > (d.deployed_at, d.status_id);
	return null;
exception when no_data_found or too_many_rows or data_exception then
	return null;
end $$;

create trigger qorpera_website_record_deployment
	after update of status on public.qorpera_event_deliveries
	for each row when (new.status = 'verified' and old.status is distinct from 'verified'
		and new.event_type in ('deployment_status', 'deployment_status.created'))
	execute function public.qorpera_website_record_deployment();

create function public.qorpera_website_forget_deployment()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	delete from public.qorpera_website_deployments where surface_id = old.id;
	new.website_bound_at := clock_timestamp();
	return new;
end $$;

create trigger qorpera_website_forget_deployment
	before update of repository_key, repository_subpath, default_branch, external_host_url, external_host_provider, publish_target
	on public.qorpera_surfaces for each row when (
		old.repository_key is distinct from new.repository_key or old.repository_subpath is distinct from new.repository_subpath
		or old.default_branch is distinct from new.default_branch or old.external_host_url is distinct from new.external_host_url
		or old.external_host_provider is distinct from new.external_host_provider
		or (old.publish_target = 'qorpera_edge') is distinct from (new.publish_target = 'qorpera_edge')
	)
	execute function public.qorpera_website_forget_deployment();

create function public.qorpera_website_deployed(s public.qorpera_surfaces)
returns public.qorpera_website_deployments language sql stable security definer set search_path = '' as $$
	select d.*
	from public.qorpera_website_deployments d
	join public.qorpera_github_autosyncs a on a.hook_id = d.hook_id and a.profile_id = s.profile_id and a.state = 'on'
	join public.qorpera_event_hooks h on h.id = a.hook_id and h.profile_id = s.profile_id and h.status = 'active' and h.proof = 'github'
		and h.environment_id = a.environment_id
	join public.qorpera_company_cofounders cof on cof.profile_id = a.profile_id and cof.environment_id = a.environment_id
	join public.qorpera_code_repositories r on r.environment_id = a.environment_id and r.profile_id = a.profile_id
		and r.owner = a.owner and r.name = a.name and lower(r.imported_from ->> 'repository') = lower(a.github_repo)
	where d.surface_id = s.id and d.profile_id = s.profile_id and d.address = s.external_host_url and s.repository_key = r.owner || '/' || r.name
		and d.deployed_at >= s.website_bound_at and a.branch = s.default_branch
		and s.publish_target in ('github_pr', 'github_push') and r.archived_at is null
		and (d.commit_sha in (r.last_main, r.main_sha, r.imported_from ->> 'commit', s.live_head_sha) or exists (
			select 1 from public.qorpera_code_changes c
			where c.environment_id = r.environment_id and c.profile_id = r.profile_id
				and c.owner = r.owner and c.name = r.name and c.state = 'landed'
				and (d.commit_sha in (c.main_before, c.main_after) or (c.kind = 'pull' and d.commit_sha = c.head_sha))
		))
$$;

create function public.qorpera_website_build_frame(s public.qorpera_surfaces, p_sha text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('previewId', p.id, 'status', p.status)
	from public.qorpera_surface_previews p
	where p.surface_id = s.id and p.profile_id = s.profile_id and p.base_sha = p_sha
		and cardinality(p.selected_change_ids) = 0 and p.exploration_session_id is null
		and p.composition_key = public.qorpera_surface_preview_composition_key(s.id, p_sha, '{}', null)
		and p.expires_at > clock_timestamp()
		and (p.status <> 'ready' or exists (
			select 1 from public.qorpera_company_site_versions v
			where v.id = p.site_version_id and v.site_id = s.site_id and v.state <> 'uploading'
		))
$$;

create function public.qorpera_website_preview_json(s public.qorpera_surfaces, p_head text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_deployed public.qorpera_website_deployments%rowtype;
begin
	if p_head is null then return null; end if;
	v_deployed := public.qorpera_website_deployed(s);
	return jsonb_build_object(
		'repositoryKey', s.repository_key, 'repositorySubpath', s.repository_subpath,
		'defaultBranch', s.default_branch, 'address', s.external_host_url,
		'commitSha', p_head, 'frame', public.qorpera_website_build_frame(s, p_head),
		'deployed', case when v_deployed.commit_sha is not null then jsonb_build_object(
			'commitSha', v_deployed.commit_sha, 'deployedAt', v_deployed.deployed_at,
			'frame', public.qorpera_website_build_frame(s, v_deployed.commit_sha)
		) end
	);
end $$;

create function public.qorpera_queue_website_previews(s public.qorpera_surfaces, p_head text, p_retry boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
	v_deployed public.qorpera_website_deployments%rowtype;
	v_sha text;
	v_key text;
	v_frame jsonb;
begin
	if p_head is null or s.site_id is null
		or not coalesce(public.qorpera_member_role(s.profile_id) in ('owner', 'admin', 'contributor'), false)
		or public.qorpera_company_deleting(s.profile_id) then return; end if;
	v_deployed := public.qorpera_website_deployed(s);
	for v_sha in select distinct sha from unnest(array[p_head, v_deployed.commit_sha]) as sha where sha is not null loop
		v_frame := public.qorpera_website_build_frame(s, v_sha);
		if v_frame ->> 'status' = 'failed' and not p_retry then continue; end if;
		v_key := public.qorpera_surface_preview_composition_key(s.id, v_sha, '{}', null);
		if v_frame is null then
			update public.qorpera_surface_previews
			set composition_key = 'retired:' || id::text, expires_at = least(expires_at, clock_timestamp())
			where surface_id = s.id and composition_key = v_key and status = 'ready'
				and (site_version_id is null or not exists (
					select 1 from public.qorpera_company_site_versions v where v.id = site_version_id
						and v.site_id = s.site_id and v.state <> 'uploading'
				));
		elsif v_frame ->> 'status' <> 'failed' and exists (
			select 1 from public.qorpera_surface_previews p where p.surface_id = s.id
				and p.composition_key = v_key and p.expires_at > clock_timestamp() + interval '12 hours'
		) then
			continue;
		end if;
		perform public.qorpera_surface_upsert_preview(s, v_sha, '{}', null);
	end loop;
end $$;

revoke all on function
	public.qorpera_website_surface(public.qorpera_surfaces),
	public.qorpera_website_preview_head(public.qorpera_surfaces),
	public.qorpera_website_record_deployment(),
	public.qorpera_website_forget_deployment(),
	public.qorpera_website_deployed(public.qorpera_surfaces),
	public.qorpera_website_build_frame(public.qorpera_surfaces, text),
	public.qorpera_website_preview_json(public.qorpera_surfaces, text),
	public.qorpera_queue_website_previews(public.qorpera_surfaces, text, boolean)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;

create function pg_temp.website_patch(p_target regprocedure, p_old text, p_new text, p_count int default 1)
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_meta jsonb;
begin
	if (length(v_def) - length(replace(v_def, p_old, ''))) <> p_count * length(p_old) then
		raise exception '20260930986000 requires % matching anchors in % for %', p_count, p_target, p_old;
	end if;
	select to_jsonb(p) - 'prosrc' into strict v_meta from pg_proc p where p.oid = p_target;
	execute replace(v_def, p_old, p_new);
	if v_meta is distinct from (select to_jsonb(p) - 'prosrc' from pg_proc p where p.oid = p_target) then
		raise exception '20260930986000 changed function metadata on %', p_target;
	end if;
end $$;

select pg_temp.website_patch(
	'public.qorpera_surface_preview_selected(uuid)'::regprocedure,
	$old$join public.qorpera_member_surface_state ms on ms.surface_id = p.surface_id
		where p.id = p_preview_id
			and ($old$,
	$new$left join public.qorpera_member_surface_state ms on ms.surface_id = p.surface_id
		where p.id = p_preview_id
			and (
				(
					cardinality(p.selected_change_ids) = 0 and p.exploration_session_id is null
					and public.qorpera_website_preview_head(surf) is not null
					and p.base_sha in (public.qorpera_website_preview_head(surf), (public.qorpera_website_deployed(surf)).commit_sha)
					and p.composition_key = public.qorpera_surface_preview_composition_key(surf.id, p.base_sha, '{}', null)
				) or$new$
);
select pg_temp.website_patch(
	'public.qorpera_surface_preview_selected(uuid)'::regprocedure,
	'surf.live_head_sha', 'coalesce(public.qorpera_website_preview_head(surf), surf.live_head_sha)', 2
);
select pg_temp.website_patch(
	'public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)'::regprocedure,
	$old$and not exists (
			select 1
			from public.qorpera_member_surface_state ms
			where ms.surface_id = p_surface.id
				and (
					(
						(cardinality(coalesce(ms.toggled_change_ids, '{}'::uuid[])) > 0 or ms.active_exploration_session_id is not null)
						and p.composition_key = public.qorpera_surface_preview_composition_key(
							p_surface.id,
							p_surface.live_head_sha,
							coalesce(ms.toggled_change_ids, '{}'::uuid[]),
							ms.active_exploration_session_id
						)
					)
					or exists (
						select 1
						from unnest(coalesce(ms.compare_session_ids, '{}'::uuid[])) as csid
						where cardinality(coalesce(ms.compare_session_ids, '{}'::uuid[])) >= 2
							and p.composition_key = public.qorpera_surface_preview_composition_key(
								p_surface.id,
								p_surface.live_head_sha,
								coalesce(ms.toggled_change_ids, '{}'::uuid[]),
								csid
							)
					)
				)
		);$old$,
	$new$and not public.qorpera_surface_preview_selected(p.id);$new$
);

do $$
declare
	v_write regprocedure := 'public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)'::regprocedure;
	v_read regprocedure := 'public.qorpera_get_surface_workspace(uuid)'::regprocedure;
	v_target regprocedure;
begin
	foreach v_target in array array[v_write, v_read] loop
		perform pg_temp.website_patch(v_target,
			'v_user_id uuid;', $new$v_user_id uuid;
	v_website_head text;$new$);
		perform pg_temp.website_patch(v_target,
			'v_surface.live_head_sha', 'coalesce(v_website_head, v_surface.live_head_sha)', 2);
		perform pg_temp.website_patch(v_target,
			$old$	if v_surface.site_id is not null then$old$,
			$new$	v_website_head := public.qorpera_website_preview_head(v_surface);
	if v_surface.site_id is not null then$new$);
		perform pg_temp.website_patch(v_target,
			$old$'previewScope',$old$,
			$new$'website', public.qorpera_website_preview_json(v_surface, v_website_head),
			'previewScope',$new$);
	end loop;
	perform pg_temp.website_patch(v_write,
		$old$	if v_surface.site_id is not null then$old$,
		$new$	perform public.qorpera_queue_website_previews(v_surface, v_website_head,
		cardinality(v_toggled) = 0 and p_exploration_session_id is null);
	if v_surface.site_id is not null then$new$);
end $$;

select pg_temp.website_patch(
	'public.qorpera_surface_enqueue_speculative_preview(uuid,uuid,uuid)'::regprocedure,
	$old$	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;$old$,
	$new$	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	v_surface.live_head_sha := coalesce(public.qorpera_website_preview_head(v_surface), v_surface.live_head_sha);$new$
);

select pg_temp.website_patch(
	'public.qorpera_set_surface_external_host(uuid,text,text,text)'::regprocedure,
	$old$	return public.qorpera_surface_summary_json(v_surface);$old$,
	$new$	if v_surface.publish_target in ('github_pr', 'github_push') then
		if v_surface.site_id is null then
			v_surface.site_id := public.qorpera_surface_ensure_site(v_surface.id);
		end if;
		perform public.qorpera_queue_website_previews(v_surface, public.qorpera_website_preview_head(v_surface), false);
	end if;
	return public.qorpera_surface_summary_json(v_surface);$new$
);

select pg_temp.website_patch(
	'public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)'::regprocedure,
	$old$perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('qorpera.surface-preview:' || p_surface_id::text, 0));
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;$old$,
	$new$perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('qorpera.surface-preview:' || p_surface_id::text, 0));
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id for share;$new$
);

select pg_temp.website_patch(
	'public.qorpera_mint_surface_preview_pass(uuid)'::regprocedure,
	$old$	if v_preview.exploration_session_id is not null then$old$,
	$new$	if v_preview.exploration_session_id is null and cardinality(v_preview.selected_change_ids) = 0
		and public.qorpera_website_preview_head(v_surface) is not null then
		if not public.qorpera_surface_preview_selected(v_preview.id) then
			raise exception 'Website preview is no longer current' using errcode = '55000';
		end if;
		v_slot := case when v_preview.base_sha = (public.qorpera_website_deployed(v_surface)).commit_sha then 7 else 6 end;
	elsif v_preview.exploration_session_id is not null then$new$
);

select pg_temp.website_patch(
	'public.qorpera_surface_base_fingerprint(public.qorpera_surfaces)'::regprocedure,
	'p_surface.live_head_sha', 'coalesce(public.qorpera_website_preview_head(p_surface), p_surface.live_head_sha)'
);
alter function public.qorpera_surface_base_fingerprint(public.qorpera_surfaces) stable;

select pg_temp.website_patch(
	'public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean)'::regprocedure,
	'v_surface.live_head_sha', 'coalesce(public.qorpera_website_preview_head(v_surface), v_surface.live_head_sha)', 2
);

select pg_temp.website_patch(
	'public.qorpera_publish_reviewed_surface(uuid,jsonb)'::regprocedure,
	$old$		if v_repository is null or v_surface.external_host_url is null then$old$,
	$new$		if public.qorpera_website_preview_head(v_surface) <> v_surface.live_head_sha then
			raise exception 'The website repository changed. Review the current preview before publishing.' using errcode = '55000';
		end if;
		if v_repository is null or v_surface.external_host_url is null then$new$
);

select pg_temp.website_patch(
	'public.qorpera_bind_surface_repository(uuid,text,text,text)'::regprocedure,
	$old$		update public.qorpera_surface_sessions set closed_for_repository_switch = true$old$,
	$new$		perform 1 from public.qorpera_surface_previews
		where surface_id = p_surface_id and status in ('composing', 'building') order by id for update;
		if exists (
			select 1 from public.qorpera_surface_previews
			where surface_id = p_surface_id and status = 'building' and lease_expires_at > clock_timestamp()
		) or exists (
			select 1 from public.qorpera_surface_preview_builds
			where surface_id = p_surface_id and state in ('queued', 'running')
		) or exists (
			select 1 from public.qorpera_surface_preview_builders b
			join public.qorpera_runtime_workers w on w.id = b.worker_id
			where b.surface_id = p_surface_id and w.state = 'active'
		) then
			raise exception 'A website preview is building. Try again when it finishes.' using errcode = '55000';
		end if;
		update public.qorpera_surface_preview_builders set member_user_id = null, updated_at = v_now
		where surface_id = p_surface_id and member_user_id is not null;
		update public.qorpera_surface_previews set status = 'failed', build_id = null, lease_token = null,
			lease_expires_at = null, error_detail = 'The website repository changed', updated_at = v_now
		where surface_id = p_surface_id and status in ('composing', 'building');
		update public.qorpera_surface_sessions set closed_for_repository_switch = true$new$
);

select pg_temp.website_patch(
	'public.qorpera_surface_request_build(text,uuid,uuid,text,text,jsonb,text,boolean)'::regprocedure,
	$old$	insert into public.qorpera_surface_preview_builders(profile_id, surface_id, member_user_id)$old$,
	$new$	if public.qorpera_website_surface(v_surface) and v_surface.repository_key is not null then
		select b.* into v_builder from public.qorpera_surface_preview_builders b
		join public.qorpera_coding_sessions cs on cs.worker_id = b.worker_id
		where b.surface_id = v_surface.id and b.member_user_id = v_member
			and (cs.repository ->> 'owner') || '/' || (cs.repository ->> 'name') is distinct from v_surface.repository_key
		for update of b;
		if found then
			if exists (select 1 from public.qorpera_runtime_workers where id = v_builder.worker_id and state = 'active')
				or exists (select 1 from public.qorpera_surface_preview_builds
					where builder_id = v_builder.id and state in ('queued', 'running')) then
				raise exception 'A preview of the previous website is still building. Try again when it finishes.' using errcode = '55000';
			end if;
			update public.qorpera_surface_preview_builders set member_user_id = null, updated_at = v_now where id = v_builder.id;
		end if;
	end if;

	insert into public.qorpera_surface_preview_builders(profile_id, surface_id, member_user_id)$new$
);

select pg_temp.website_patch(
	'public.qorpera_surface_request_build(text,uuid,uuid,text,text,jsonb,text,boolean)'::regprocedure,
	$old$	v_recipe_sha := encode(extensions.digest(convert_to(p_recipe::text, 'utf8'), 'sha256'), 'hex');$old$,
	$new$	v_recipe_sha := encode(extensions.digest(convert_to(case
		when public.qorpera_website_preview_head(v_surface) is not null then
			jsonb_build_array(v_surface.repository_key, v_surface.repository_subpath, v_surface.default_branch,
				extract(epoch from v_surface.website_bound_at), p_commit_sha, coalesce(p_defer_settle, false), p_recipe)::text
		when public.qorpera_website_surface(v_surface) and v_surface.repository_key is not null then
			jsonb_build_array(v_surface.repository_key, v_surface.repository_subpath, v_surface.default_branch,
				extract(epoch from v_surface.website_bound_at), p_recipe)::text
		else p_recipe::text end, 'utf8'), 'sha256'), 'hex');$new$
);

select pg_temp.website_patch(
	'public.qorpera_begin_surface_preview_build(uuid,uuid)'::regprocedure,
	$old$			'repositoryKey', v_build.repository_key,$old$,
	$new$			'repositoryKey', v_build.repository_key,
			'isolatedCheckout', public.qorpera_website_preview_head(v_surface) is not null,$new$
);

alter table public.qorpera_surface_sessions add column website_auto_title boolean;

create function public.qorpera_website_brief(p_text text)
returns text language plpgsql immutable set search_path = '' as $$
declare
	v_text text := btrim(p_text);
	v_subject text := substring(v_text from '^Re: \[([^]\n]+)\]');
	v_title text := '';
	v_word text;
begin
	v_text := regexp_replace(v_text, '^Re: \[[^]\n]+\]\s*', '');
	v_text := regexp_replace(v_text, 'https?://\S+', ' ', 'gi');
	v_text := regexp_replace(v_text, '^[#*>\s-]+', '');
	v_text := regexp_replace(v_text,
		'^(?:(?:hi|hey|hello|hej|please|kindly|now|just|(?:could|can|would|will) you|i(?:[''’]d| would) (?:like|love)(?: you)? to|i want (?:you )?to|let[''’]s|kan du|vil du|jeg (?:vil gerne|ønsker)(?: have)?(?: at du)?|venligst|lige|prøv at)[\s,!:]+)+', '', 'i');
	v_text := regexp_replace(v_text, '^(?:make|create|build) (?:a )?(?:new|different|fresh) design for ', 'Redesign ', 'i');
	v_text := regexp_replace(v_text, '^a more ', '', 'i');
	v_text := regexp_replace(v_text, '(?:[!?\n]|\.(?:\s|$)|[,;]\s| (?:and then|so that|that[''’]s|så den|så det) ).*$', '', 'i');
	if v_subject is not null and (btrim(v_text) = '' or v_text ~* '^(try again|retry|one more|prøv igen)$') then
		v_text := v_subject;
	end if;
	foreach v_word in array (regexp_split_to_array(btrim(v_text), '\s+'))[1:6] loop
		exit when v_title <> '' and length(v_title) + length(v_word) + 1 > 36;
		v_title := btrim(v_title || ' ' || v_word);
	end loop;
	v_title := regexp_replace(v_title, '(?: (?:and|or|the|a|an|in|to|on|for|with|of|at|that|og|i|på|med|til|en|et|den|det))+$', '', 'i');
	return coalesce(nullif(upper(left(v_title, 1)) || substr(v_title, 2, 35), ''), 'Website');
end $$;

create function public.qorpera_website_session_title(p_session public.qorpera_surface_sessions, p_changes jsonb)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
	v_heading text;
begin
	if p_session.website_auto_title is not true then
		if p_session.website_auto_title is false or length(p_session.title) <> 80
			or p_session.title is distinct from left(btrim(p_session.prompt), 80)
			or p_session.origin_kind not in ('member', 'point_to_change', 'cofounder')
			or not exists (select 1 from public.qorpera_surfaces s where s.id = p_session.surface_id and public.qorpera_website_surface(s))
		then return p_session.title; end if;
	end if;
	select case when count(*) = 1 then min(ch ->> 'title')
		when min(heading) = max(heading) then min(heading) end into v_heading
	from (
		select ch, coalesce(nullif(btrim(ch ->> 'optionGroupTitle'), ''), ch ->> 'title') as heading
		from jsonb_array_elements(p_changes) ch where ch ->> 'status' <> 'discarded'
	) as candidates;
	if v_heading is not null then return public.qorpera_website_brief(v_heading); end if;
	if p_session.website_auto_title then return p_session.title; end if;
	return public.qorpera_website_brief(p_session.prompt);
end $$;

revoke all on function public.qorpera_website_brief(text),
	public.qorpera_website_session_title(public.qorpera_surface_sessions, jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;

do $$
declare
	v_target regprocedure;
begin
	foreach v_target in array array[
		'public.qorpera_start_surface_session(uuid,text,text,text,text,jsonb,integer,text,text[],text)'::regprocedure,
		'public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[])'::regprocedure
	] loop
		perform pg_temp.website_patch(v_target,
			$old$	v_title := coalesce(nullif(btrim(coalesce(p_title, '')), ''), left(v_prompt, 80));$old$,
			$new$	v_surface.live_head_sha := coalesce(public.qorpera_website_preview_head(v_surface), v_surface.live_head_sha);
	v_title := coalesce(nullif(btrim(p_title), ''), case when public.qorpera_website_surface(v_surface)
		then public.qorpera_website_brief(v_prompt) else left(v_prompt, 80) end);$new$);
		perform pg_temp.website_patch(v_target, 'title, prompt,', 'title, website_auto_title, prompt,', 2);
		perform pg_temp.website_patch(v_target, 'v_machine_id, v_title, v_prompt,',
			$new$v_machine_id, v_title,
			public.qorpera_website_surface(v_surface) and nullif(btrim(p_title), '') is null, v_prompt,$new$);
		perform pg_temp.website_patch(v_target, 'left(v_variant_label, 160),',
			$new$left(v_variant_label, 160),
				public.qorpera_website_surface(v_surface) and nullif(btrim(p_variant_labels[v_idx]), '') is null,$new$);
	end loop;
	v_target := 'public.qorpera_spawn_cross_surface_session(uuid,text,text,text,jsonb)'::regprocedure;
	perform pg_temp.website_patch(v_target, 'machine_id, title, prompt,', 'machine_id, title, website_auto_title, prompt,');
	perform pg_temp.website_patch(v_target, 'left(v_title, 160), v_prompt,',
		$new$case when public.qorpera_website_surface(v_target) and nullif(btrim(p_title), '') is null
			then public.qorpera_website_brief(v_prompt) else left(v_title, 160) end,
		public.qorpera_website_surface(v_target) and nullif(btrim(p_title), '') is null, v_prompt,$new$);
	perform pg_temp.website_patch(v_target, 'v_target.live_head_sha', 'coalesce(public.qorpera_website_preview_head(v_target), v_target.live_head_sha)');
	v_target := 'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure;
	perform pg_temp.website_patch(v_target, $old$'title', p_session.title,$old$,
		$new$'title', public.qorpera_website_session_title(p_session, changes_agg.items),$new$);
	perform pg_temp.website_patch(v_target, $old$'explorationVariantLabel', p_session.exploration_variant_label,$old$,
		$new$'explorationVariantLabel', case when p_session.website_auto_title and p_session.exploration_id is not null
			then public.qorpera_website_session_title(p_session, changes_agg.items) else p_session.exploration_variant_label end,$new$);
end $$;

select pg_temp.website_patch(
	'public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure,
	$old$'mainSha', v_surface.live_head_sha,$old$,
	$new$'mainSha', coalesce(public.qorpera_website_preview_head(v_surface), v_surface.live_head_sha),$new$
);

select pg_temp.website_patch(
	'public.qorpera_review_surface_session(uuid,text,uuid,jsonb)'::regprocedure,
	$old$v_changes jsonb;$old$,
	$new$v_changes jsonb;
	v_following jsonb;
	v_approved jsonb;$new$
);

select pg_temp.website_patch(
	'public.qorpera_review_surface_session(uuid,text,uuid,jsonb)'::regprocedure,
	$old$	perform 1 from public.qorpera_surface_changes where session_id = p_session_id order by seq, id for update;$old$,
	$new$	if p_action = 'approve_all' and public.qorpera_website_surface(v_surface)
		and v_surface.publish_target in ('github_pr', 'github_push') then
		perform 1 from public.qorpera_code_repositories r
		join public.qorpera_company_cofounders cof on cof.profile_id = r.profile_id and cof.environment_id = r.environment_id
		where r.profile_id = v_surface.profile_id and r.owner || '/' || r.name = v_surface.repository_key
		for share of r;
		if (p_review ->> 'websiteBaseSha') is distinct from public.qorpera_website_preview_head(v_surface) then
			raise exception 'The website repository changed. Review the current preview before publishing.' using errcode = '55000';
		end if;
		v_following := p_review -> 'websiteFollowing';
		if v_following is not null then
			if jsonb_typeof(v_following) <> 'array' or p_review ->> 'websiteBaseSha' is null then
				raise exception 'Invalid website approval' using errcode = '22023';
			end if;
			if jsonb_array_length(v_following) <> (
				select count(distinct c.session_id) from public.qorpera_surface_changes c
				where c.surface_id = v_surface.id and c.profile_id = v_surface.profile_id and c.session_id <> p_session_id
					and c.kind = 'git_range' and c.status = 'staged' and v_following ? c.session_id::text
			) then
				raise exception 'The versions changed. Check the preview and try again.' using errcode = '55000';
			end if;
		end if;
		p_review := p_review - 'websiteBaseSha' - 'websiteFollowing';
	end if;
	perform 1 from public.qorpera_surface_changes where session_id = p_session_id order by seq, id for update;$new$
);

select pg_temp.website_patch(
	'public.qorpera_approve_session_all(uuid)'::regprocedure,
	$old$jsonb_build_object('changeIds', to_jsonb(v_change_ids), 'autoPublish', v_surface.auto_publish),$old$,
	$new$jsonb_build_object('changeIds', to_jsonb(v_change_ids), 'autoPublish', v_surface.auto_publish)
					|| jsonb_strip_nulls(jsonb_build_object('websiteBaseSha', public.qorpera_website_preview_head(v_surface))),$new$
);

select pg_temp.website_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	$old$'expectMainSha', surf.live_head_sha,$old$,
	$new$'expectMainSha', case when j.kind = 'land_change' then
					coalesce(j.payload ->> 'websiteBaseSha', public.qorpera_website_preview_head(surf), surf.live_head_sha)
					else surf.live_head_sha end,$new$
);

select pg_temp.website_patch(
	'public.qorpera_review_surface_session(uuid,text,uuid,jsonb)'::regprocedure,
	$old$	return public.qorpera_approve_session_all(p_session_id);$old$,
	$new$	v_approved := public.qorpera_approve_session_all(p_session_id);
		if v_following is not null then
			update public.qorpera_surface_jobs
			set payload = payload || jsonb_build_object('websiteFollowing', v_following)
			where surface_id = v_surface.id and session_id = p_session_id and profile_id = v_surface.profile_id
				and kind = 'land_change' and status = 'queued' and requested_by_user_id = auth.uid()
				and payload ? 'websiteBaseSha';
		end if;
		return v_approved;$new$
);

select pg_temp.website_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	$old$and peer.id is distinct from j.session_id$old$,
	$new$and peer.id is distinct from j.session_id
							and not (coalesce(j.payload -> 'websiteFollowing', '[]'::jsonb) ? peer.id::text)$new$
);

select pg_temp.website_patch(
	'public.qorpera_approve_session_all(uuid)'::regprocedure,
	$old$if public.qorpera_surface_needs_standalone_reconciliation(v_surface, v_change_ids) then$old$,
	$new$if public.qorpera_surface_needs_standalone_reconciliation(v_surface, v_change_ids) then
			if public.qorpera_website_preview_head(v_surface) is not null then
				raise exception 'Preview this change on its own first. It needs a new review.' using errcode = '55000';
			end if;$new$
);

do $$
declare
	v_finish regprocedure := 'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure;
begin
	perform pg_temp.website_patch(v_finish,
		$old$status = 'staged',
				conflict_paths = null
			where id = any(v_change_ids) and surface_id = v_job.surface_id and status = 'merging';$old$,
		$new$status = case when v_job.payload ? 'websiteBaseSha' then 'conflicted' else 'staged' end,
				conflict_paths = case when v_job.payload ? 'websiteBaseSha' then coalesce(p_conflict_paths, '{}'::text[]) end
			where id = any(v_change_ids) and surface_id = v_job.surface_id and status = 'merging';$new$);
	perform pg_temp.website_patch(v_finish,
		$old$and not (v_job.payload ? 'reconciliationId') then$old$,
		$new$and not (v_job.payload ? 'reconciliationId') and not (v_job.payload ? 'websiteBaseSha') then$new$);
end $$;

drop function pg_temp.website_patch(regprocedure, text, text, int);

commit;
