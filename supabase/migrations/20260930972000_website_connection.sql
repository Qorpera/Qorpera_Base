begin;
set local lock_timeout = '3s';

alter table public.qorpera_surface_sessions
	add column closed_for_repository_switch boolean not null default false
		check (not closed_for_repository_switch or state in ('completed', 'discarded'));

create function public.qorpera_connect_surface_website(
	p_surface_id uuid,
	p_previous jsonb,
	p_repository_key text,
	p_github_repository text,
	p_default_branch text,
	p_external_host_url text,
	p_external_host_provider text,
	p_publish_target text,
	p_repository_subpath text default null
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_profile uuid;
	v_repository public.qorpera_code_repositories%rowtype;
	v_change_repository boolean;
	v_subpath text := public.qorpera_surface_normalize_subpath(p_repository_subpath);
	v_now timestamptz;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Only founders and admins manage website connections' using errcode = '42501';
	end if;
	select s.profile_id into v_profile from public.qorpera_surfaces s where s.id = p_surface_id;
	if v_profile is null or not coalesce(public.qorpera_member_role(v_profile) in ('owner', 'admin'), false) then
		raise exception 'Only founders and admins manage website connections' using errcode = '42501';
	end if;

	perform 1 from public.qorpera_surface_jobs
	where surface_id = p_surface_id and status in ('queued', 'running') order by id for update;
	perform 1 from public.qorpera_surface_sessions
	where surface_id = p_surface_id and not closed_for_repository_switch order by id for update;
	select * into strict v_surface from public.qorpera_surfaces
	where id = p_surface_id and profile_id = v_profile for update;

	if v_surface.status is distinct from 'active' or v_surface.source_kind is distinct from 'code_repo'
		or v_surface.archetype is distinct from 'live_build' or not (
			v_surface.surface_kind is not distinct from 'website' or (
				coalesce(v_surface.surface_kind, 'custom') in ('custom', 'members')
				and coalesce(v_surface.icon, '') in ('', 'globe', 'page')
				and coalesce(v_surface.slug, '') !~ '(mobile|ios|android|desktop|dashboard|finance|kpi|metrics|(^|-)(app|portal)(-|$))'
			)
		) then
		raise exception 'Choose an active website before connecting a repository' using errcode = '22023';
	end if;
	if p_previous is distinct from (public.qorpera_surface_publish_snapshot(v_surface)
		|| jsonb_build_object('externalHostProvider', v_surface.external_host_provider, 'autoPublish', v_surface.auto_publish)) then
		raise exception 'Publishing settings changed. Reopen the guide to review them.' using errcode = '55000';
	end if;
	if p_repository_key is null and p_repository_subpath is null
		and p_github_repository is null and p_default_branch is null then
		return public.qorpera_set_surface_external_host(p_surface_id, p_external_host_url, p_external_host_provider, p_publish_target);
	end if;
	if nullif(btrim(p_external_host_url), '') is null or p_publish_target is null
		or not coalesce(public.qorpera_surface_repository_key_valid(p_repository_key), false)
		or not coalesce(public.qorpera_surface_default_branch_valid(p_default_branch), false) then
		raise exception 'Choose a repository, branch and site address' using errcode = '22023';
	end if;
	if v_subpath is not null and not public.qorpera_surface_repository_subpath_valid(v_subpath) then
		raise exception 'Use a relative subfolder like packages/web.' using errcode = '22023';
	end if;
	select * into v_repository from public.qorpera_code_repositories r
	where r.profile_id = v_profile and r.owner || '/' || r.name = p_repository_key
		and r.archived_at is null and r.imported_from ->> 'kind' = 'github'
		and r.imported_from ->> 'repository' = p_github_repository
		and nullif(btrim(p_github_repository), '') is not null
		and not exists (
			select 1 from public.qorpera_code_requests req
			where req.environment_id = r.environment_id and req.owner = r.owner and req.name = r.name
				and req.kind = 'import' and req.state in ('queued', 'running')
		)
	for share;
	v_change_repository := lower(v_surface.repository_key) is distinct from lower(p_repository_key);
	if v_repository.profile_id is null or p_default_branch is distinct from (case
		when v_change_repository then coalesce(nullif(v_repository.imported_from ->> 'branch', ''), 'main')
		else v_surface.default_branch end) then
		raise exception 'The GitHub repository or branch changed. Reopen the guide to review it.' using errcode = '55000';
	end if;

	if v_change_repository or v_surface.repository_subpath is distinct from v_subpath then
		if v_surface.publish_status = 'publishing'
			or exists (select 1 from public.qorpera_surface_jobs where surface_id = p_surface_id and status in ('queued', 'running')) then
			raise exception 'Wait for website jobs to finish before switching repositories.' using errcode = '55000';
		end if;
		v_now := clock_timestamp();
		update public.qorpera_surface_sessions ss
		set state = 'completed', closed_at = v_now, updated_at = v_now
		where ss.surface_id = p_surface_id and ss.profile_id = v_profile
			and ss.state = 'ready' and ss.origin_kind in ('member', 'cofounder')
			and not ss.is_internal and not ss.has_active_chat and ss.question is null
			and ss.base_sha is not null and ss.branch_head_sha = ss.base_sha
			and ss.exploration_id is null and ss.external_pr is null and ss.track_branch is null
			and ss.lease_token is null and ss.lease_expires_at is null and ss.wake_id is null
			and to_jsonb(ss) ->> 'waiting_on_usage_user_id' is null and to_jsonb(ss) ->> 'waiting_on_usage_until' is null
			and ss.turn_requested_by_user_id is null and ss.current_activity is null
			and ss.supersede_key is null and cardinality(ss.preview_base_change_ids) = 0
			and not exists (select 1 from public.qorpera_surface_changes where session_id = ss.id)
			and not exists (select 1 from public.qorpera_surface_session_artifacts where session_id = ss.id)
			and not exists (select 1 from public.qorpera_surface_escalations where session_id = ss.id and resolved_at is null)
			and not exists (select 1 from public.qorpera_surface_build_handbacks where session_id = ss.id and state in ('pending', 'queued'))
			and not exists (select 1 from public.qorpera_coding_sessions where surface_session_id = ss.id and phase <> 'completed')
			and (ss.worker_id is null or exists (
				select 1 from public.qorpera_runtime_workers where id = ss.worker_id and profile_id = v_profile and state = 'succeeded'
			));

		if exists (
			select 1 from public.qorpera_surface_sessions
			where surface_id = p_surface_id and state not in ('completed', 'discarded')
		) then
			raise exception 'Finish open website conversations and review their layers before switching repositories.' using errcode = '55000';
		end if;
		perform public.qorpera_bind_surface_repository(p_surface_id, p_repository_key, v_subpath, p_default_branch);
	end if;

	return public.qorpera_set_surface_external_host(p_surface_id, p_external_host_url, p_external_host_provider, p_publish_target);
end $$;

revoke all on function public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text) to authenticated;

create function pg_temp.website_connection_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_meta jsonb;
begin
	if (length(v_def) - length(replace(v_def, p_old, ''))) <> length(p_old) then
		raise exception '20260930972000 requires one matching anchor in %', p_target;
	end if;
	select to_jsonb(p) - 'prosrc' into strict v_meta from pg_proc p where p.oid = p_target;
	execute replace(v_def, p_old, p_new);
	if v_meta is distinct from (select to_jsonb(p) - 'prosrc' from pg_proc p where p.oid = p_target) then
		raise exception '20260930972000 changed function metadata on %', p_target;
	end if;
end $$;

select pg_temp.website_connection_patch(
	'public.qorpera_reply_surface_session(uuid,text,boolean,uuid)'::regprocedure,
	$old$	if (v_session.exploration_id is not null and v_session.state = 'discarded') or exists ($old$,
	$new$	if v_session.closed_for_repository_switch then
		raise exception 'This conversation belongs to the previous repository. Start a new change.' using errcode = '55000';
	end if;
	if (v_session.exploration_id is not null and v_session.state = 'discarded') or exists ($new$
);

select pg_temp.website_connection_patch(
	'public.qorpera_bind_surface_repository(uuid,text,text,text)'::regprocedure,
	$old$	where ss.surface_id = p_surface_id and ss.state not in ('completed', 'discarded')$old$,
	$new$	where ss.surface_id = p_surface_id and not ss.closed_for_repository_switch$new$
);

select pg_temp.website_connection_patch(
	'public.qorpera_bind_surface_repository(uuid,text,text,text)'::regprocedure,
	$old$	v_repo_changed := lower(coalesce(v_surface.repository_key, '')) is distinct from v_repo_key;$old$,
	$new$	v_repo_changed := lower(coalesce(v_surface.repository_key, '')) is distinct from v_repo_key;

	if v_surface.archetype = 'live_build' and v_surface.source_kind = 'code_repo' and (
		v_surface.surface_kind is not distinct from 'website' or (
			coalesce(v_surface.surface_kind, 'custom') in ('custom', 'members')
			and coalesce(v_surface.icon, '') in ('', 'globe', 'page')
			and coalesce(v_surface.slug, '') !~ '(mobile|ios|android|desktop|dashboard|finance|kpi|metrics|(^|-)(app|portal)(-|$))'
		)
	) and (
		v_repo_changed or v_surface.repository_subpath is distinct from v_repo_subpath
		or v_surface.default_branch is distinct from v_default_branch
	) then
		if v_surface.unpublished_change_count > 0
			or exists (
				select 1 from public.qorpera_surface_changes where surface_id = p_surface_id
					and kind = 'git_range' and status in ('staged', 'conflicted', 'merging')
			)
			or (v_surface.live_head_sha is not null and v_surface.live_head_sha is distinct from v_surface.published_head_sha)
			or exists (select 1 from public.qorpera_surface_publish_asks where surface_id = p_surface_id and status = 'open') then
			raise exception 'Review and publish or undo unpublished changes before switching repositories.' using errcode = '55000';
		end if;
		if exists (
			select 1 from public.qorpera_surface_sessions where surface_id = p_surface_id
				and state not in ('completed', 'discarded')
		) then
			raise exception 'Finish open website conversations and review their layers before switching repositories.' using errcode = '55000';
		end if;
		update public.qorpera_surface_sessions set closed_for_repository_switch = true
		where surface_id = p_surface_id and not closed_for_repository_switch;
		update public.qorpera_member_surface_state
		set active_exploration_session_id = null, selected_session_id = null, toggled_change_ids = '{}',
			compare_session_ids = '{}', preview_scope = 'combined', active_route = '/', updated_at = v_now
		where surface_id = p_surface_id;
		update public.qorpera_surface_previews
		set composition_key = 'retired:' || id::text, expires_at = least(expires_at, v_now), updated_at = v_now
		where surface_id = p_surface_id and composition_key <> 'retired:' || id::text;
	end if;$new$
);

drop function pg_temp.website_connection_patch(regprocedure, text, text);

do $$
declare
	v_owner name := (select pg_get_userbyid(proowner) from pg_proc
		where oid = 'public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)'::regprocedure);
begin
	if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker', 'qorpera_site_relay') then
		raise exception '20260930972000 function has an API owner: %', v_owner;
	end if;
end $$;

notify pgrst, 'reload schema';
commit;
