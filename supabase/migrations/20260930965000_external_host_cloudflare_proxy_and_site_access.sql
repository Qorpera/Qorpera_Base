begin;
set local lock_timeout = '3s';

do $$ begin
	if exists (
		select 1
		from information_schema.columns
		where table_schema = 'public'
			and table_name = 'qorpera_company_site_domains'
			and column_name = 'proxied'
	) then
		raise exception '20260930965000_external_host_cloudflare_proxy_and_site_access is already applied';
	end if;
	if to_regclass('public.qorpera_company_site_domains') is null
		or to_regclass('public.qorpera_company_sites') is null
		or to_regclass('public.qorpera_surfaces') is null
		or to_regclass('public.qorpera_code_repositories') is null
		or to_regclass('public.qorpera_cloud_connector_operations') is null
		or to_regprocedure('public.qorpera_add_company_site_domain(uuid,text,boolean)') is null
		or to_regprocedure('public.qorpera_set_company_site_password(uuid,text)') is null
		or to_regprocedure('public.qorpera_company_site_hosting(uuid)') is null
		or to_regprocedure('public.qorpera_web_edge_snapshot()') is null
		or to_regprocedure('public.qorpera_surface_summary_json(public.qorpera_surfaces)') is null
		or to_regprocedure('public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)') is null then
		raise exception '20260930965000 requires earlier web hosting, surface and connector migrations first';
	end if;
end $$;

alter table public.qorpera_company_site_domains
	add column proxied boolean not null default false;

alter table public.qorpera_company_sites
	add column offline_message text
		check (
			offline_message is null
			or (
				char_length(offline_message) between 1 and 280
				and btrim(offline_message) <> ''
				and offline_message !~ '[[:cntrl:]]'
			)
		);

drop trigger if exists qorpera_web_notify_domains_update on public.qorpera_company_site_domains;

create trigger qorpera_web_notify_domains_update
	after update on public.qorpera_company_site_domains
	for each row
	when (
		old.hostname is distinct from new.hostname
		or old.is_apex is distinct from new.is_apex
		or old.is_primary is distinct from new.is_primary
		or old.proxied is distinct from new.proxied
		or old.status is distinct from new.status
		or old.verification_token is distinct from new.verification_token
	)
	execute function public.qorpera_web_notify_route_change();

drop function public.qorpera_add_company_site_domain(uuid, text, boolean);

create function public.qorpera_add_company_site_domain(
	p_site_id uuid,
	p_hostname text,
	p_is_apex boolean,
	p_proxied boolean default false
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_site public.qorpera_company_sites%rowtype;
	v_role public.qorpera_profile_role;
	v_settings public.qorpera_site_settings%rowtype;
	v_host text := lower(btrim(coalesce(p_hostname, '')));
	v_token text;
	v_domain public.qorpera_company_site_domains%rowtype;
	v_existing_count integer;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Only founders and admins manage site domains' using errcode = '42501';
	end if;
	if p_site_id is null or p_is_apex is null or p_proxied is null then
		raise exception 'Site and domain are required' using errcode = '22023';
	end if;
	select site.* into v_site from public.qorpera_company_sites as site where site.id = p_site_id for update;
	if not found then
		raise exception 'Only founders and admins manage site domains' using errcode = '42501';
	end if;
	v_role := public.qorpera_member_role(v_site.profile_id);
	if v_role is null or v_role not in ('owner', 'admin') then
		raise exception 'Only founders and admins manage site domains' using errcode = '42501';
	end if;
	if v_site.taken_down_at is not null then
		raise exception 'SITE_TAKEN_DOWN' using errcode = '42501';
	end if;
	select settings.* into v_settings from public.qorpera_site_settings as settings limit 1;
	if not coalesce(v_settings.enabled and v_settings.domains_enabled, false) then
		raise exception 'CUSTOM_DOMAINS_DISABLED' using errcode = '42501';
	end if;
	if right(v_host, 1) = '.' then
		v_host := left(v_host, -1);
	end if;
	if char_length(v_host) not between 4 and 253
		or v_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
		or v_host ~ '(^|\.)qorpera\.(com|site)$'
		or v_host ~ '^[0-9.]+$' then
		raise exception 'DOMAIN_INVALID' using errcode = '22023';
	end if;
	select count(*) into v_existing_count from public.qorpera_company_site_domains as dom where dom.site_id = v_site.id;
	if v_existing_count >= 5 then
		raise exception 'SITE_DOMAIN_LIMIT_REACHED' using errcode = '22023';
	end if;
	v_token := encode(extensions.gen_random_bytes(16), 'hex');
	insert into public.qorpera_company_site_domains (
		site_id, profile_id, hostname, is_apex, is_primary, proxied, status, verification_token
	) values (
		v_site.id, v_site.profile_id, v_host, p_is_apex, false, p_proxied, 'pending_dns', v_token
	) returning * into v_domain;
	return jsonb_build_object(
		'schema', 'qorpera.company-site-domain/v1',
		'id', v_domain.id,
		'siteId', v_domain.site_id,
		'hostname', v_domain.hostname,
		'isApex', v_domain.is_apex,
		'isPrimary', v_domain.is_primary,
		'proxied', v_domain.proxied,
		'status', v_domain.status,
		'verificationToken', v_domain.verification_token,
		'dns', jsonb_build_object(
			'recordType', case when v_domain.is_apex then 'A' else 'CNAME' end,
			'ipv4', host(v_settings.edge_ipv4),
			'ipv6', host(v_settings.edge_ipv6),
			'cnameTarget', v_settings.edge_cname_target,
			'txtHost', '_qorpera.' || v_domain.hostname,
			'txtValue', 'qorpera-verify=' || v_domain.verification_token
		)
	);
end $$;

revoke all on function public.qorpera_add_company_site_domain(uuid, text, boolean, boolean)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_add_company_site_domain(uuid, text, boolean, boolean)
	to authenticated;

create function public.qorpera_set_company_site_access(
	p_site_id uuid,
	p_access text,
	p_password text default null,
	p_offline_message text default null
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_site public.qorpera_company_sites%rowtype;
	v_role public.qorpera_profile_role;
	v_access text := lower(btrim(coalesce(p_access, '')));
	v_message text := nullif(btrim(coalesce(p_offline_message, '')), '');
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Only founders and admins manage site visibility' using errcode = '42501';
	end if;
	if p_site_id is null or v_access not in ('live', 'password', 'offline') then
		raise exception 'SITE_ACCESS_INVALID' using errcode = '22023';
	end if;
	select site.* into v_site from public.qorpera_company_sites as site where site.id = p_site_id for update;
	if not found then
		raise exception 'Only founders and admins manage site visibility' using errcode = '42501';
	end if;
	v_role := public.qorpera_member_role(v_site.profile_id);
	if v_role is null or v_role not in ('owner', 'admin') then
		raise exception 'Only founders and admins manage site visibility' using errcode = '42501';
	end if;
	if v_site.taken_down_at is not null then
		raise exception 'SITE_TAKEN_DOWN' using errcode = '42501';
	end if;
	if v_site.kind = 'app' then
		raise exception 'Use app authentication settings for apps' using errcode = '22023';
	end if;
	if v_access = 'offline' then
		if v_message is null or char_length(v_message) > 280 or v_message ~ '[[:cntrl:]]' then
			raise exception 'SITE_OFFLINE_MESSAGE_INVALID' using errcode = '22023';
		end if;
	elsif v_access = 'password' and p_password is not null then
		perform public.qorpera_set_company_site_password(v_site.id, p_password);
	end if;
	perform public.qorpera_set_company_site_public(v_site.id, v_access = 'live');
	if v_access = 'offline' then
		update public.qorpera_company_sites set offline_message = v_message where id = v_site.id;
	end if;
	return jsonb_build_object(
		'schema', 'qorpera.company-site-access/v1',
		'siteId', v_site.id,
		'access', v_access,
		'isPublic', v_access = 'live',
		'offlineMessage', case when v_access = 'offline' then v_message end
	);
end $$;

revoke all on function public.qorpera_set_company_site_access(uuid, text, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_set_company_site_access(uuid, text, text, text)
	to authenticated;

create function public.qorpera_surface_external_host_url_valid(p_url text)
returns boolean
language sql immutable set search_path = '' as $$
	select coalesce(
		p_url is not null
		and char_length(p_url) between 12 and 255
		and p_url ~ '^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:/[^\s[:cntrl:]]*)?$'
		and strpos(p_url, '@') = 0
		and strpos(p_url, '?') = 0
		and strpos(p_url, '#') = 0,
		false
	)
$$;

revoke all on function public.qorpera_surface_external_host_url_valid(text)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;

alter table public.qorpera_surfaces
	add column last_publish_pr_number integer check (last_publish_pr_number > 0),
	add column external_host_url text
		check (external_host_url is null or public.qorpera_surface_external_host_url_valid(external_host_url)),
	add column external_host_provider text
		check (external_host_provider is null or external_host_provider in ('cloudflare', 'vercel', 'custom')),
	add column publish_target text not null default 'qorpera_edge'
		check (publish_target in ('qorpera_edge', 'github_pr', 'github_push')),
	add constraint github_publish_requires_confirmation check (publish_target = 'qorpera_edge' or not auto_publish);

create temp table ehcp_before as
select oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc as p
where p.pronamespace = 'public'::regnamespace
	and p.oid = any(array[
		'public.qorpera_approve_surface_change(uuid,boolean)'::regprocedure,
		'public.qorpera_approve_session_all(uuid)'::regprocedure,
		'public.qorpera_ship_surface_track(uuid,boolean)'::regprocedure,
		'public.qorpera_combine_surface_tracks(uuid,uuid[],boolean)'::regprocedure,
		'public.qorpera_reply_surface_session(uuid,text,boolean,uuid)'::regprocedure,
		'public.qorpera_revoke_company_connector_secrets(uuid)'::regprocedure,
		'public.qorpera_publish_surface(uuid)'::regprocedure,
		'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
		'public.qorpera_surface_trigger_runtime_refresh(uuid,uuid)'::regprocedure,
		'public.qorpera_set_company_site_public(uuid,boolean)'::regprocedure,
		'public.qorpera_authorize_github_sync_credential(uuid,text,uuid,uuid,text,jsonb)'::regprocedure,
		'public.qorpera_bind_surface_repository(uuid,text,text,text)'::regprocedure,
		'public.qorpera_company_site_hosting(uuid)'::regprocedure,
		'public.qorpera_web_edge_snapshot()'::regprocedure,
		'public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure,
		'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure
	]);

create function pg_temp.ehcp_apply(p_def text, p_label text, p_pairs text[])
returns text language plpgsql as $$
declare
	v_def text := p_def;
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930965000 anchor found % time(s) in %, expected 1: %',
				v_found, p_label, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	return v_def;
end $$;

create function pg_temp.ehcp_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
begin
	execute pg_temp.ehcp_apply(pg_get_functiondef(p_target), p_target::text, p_pairs);
end $$;

do $$
declare
	v_target regprocedure;
begin
	foreach v_target in array array[
		'public.qorpera_approve_surface_change(uuid,boolean)'::regprocedure,
		'public.qorpera_approve_session_all(uuid)'::regprocedure,
		'public.qorpera_ship_surface_track(uuid,boolean)'::regprocedure
	] loop
		perform pg_temp.ehcp_patch(v_target, array[
			$old$	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;$old$,
			$new$	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
	if v_session.exploration_id is not null and not exists (
		select 1 from public.qorpera_surface_explorations e
		where e.id = v_session.exploration_id and e.surface_id = v_session.surface_id
			and e.status = 'chosen' and e.chosen_session_id = v_session.id
	) then
		raise exception 'Choose a version before approving its changes' using errcode = '55000';
	end if;$new$
		]);
	end loop;
end $$;

select pg_temp.ehcp_patch(
	'public.qorpera_combine_surface_tracks(uuid,uuid[],boolean)'::regprocedure,
	array[
		$old$		raise exception 'Track session does not belong to surface' using errcode = '42501';
	end if;$old$,
		$new$		raise exception 'Track session does not belong to surface' using errcode = '42501';
	end if;

	if exists (
		select 1 from public.qorpera_surface_sessions s
		where s.id = any(v_session_ids) and s.exploration_id is not null and not exists (
			select 1 from public.qorpera_surface_explorations e
			where e.id = s.exploration_id and e.surface_id = s.surface_id
				and e.status = 'chosen' and e.chosen_session_id = s.id
		)
	) then
		raise exception 'Choose a version before approving its changes' using errcode = '55000';
	end if;$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_reply_surface_session(uuid,text,boolean,uuid)'::regprocedure,
	array[
		$old$	if p_change_id is not null and not exists (
		select 1 from public.qorpera_surface_changes ch$old$,
		$new$	if (v_session.exploration_id is not null and v_session.state = 'discarded') or exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.id = p_change_id and ch.session_id = p_session_id and ch.status = 'discarded'
			and (ch.discarded_by_exploration or ch.option_group_key is not null)
	) then
		raise exception 'This version is no longer open' using errcode = '55000';
	end if;
	if p_change_id is not null and not exists (
		select 1 from public.qorpera_surface_changes ch$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_set_company_site_public(uuid,boolean)'::regprocedure,
	array[
		$old$set is_public = p_public, updated_at$old$,
		$new$set is_public = p_public, offline_message = null, updated_at$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_surface_trigger_runtime_refresh(uuid,uuid)'::regprocedure,
	array[
		$old$	if v_has_live then$old$,
		$new$	if v_has_live and v_surface.publish_target = 'qorpera_edge' then$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_bind_surface_repository(uuid,text,text,text)'::regprocedure,
	array[
		$old$		repository_key = v_repo_key,$old$,
		$new$		repository_key = v_repo_key,
		last_publish_pr_number = case when not v_repo_changed then last_publish_pr_number end,
		external_host_url = case when not v_repo_changed then external_host_url end,
		external_host_provider = case when not v_repo_changed then external_host_provider end,
		publish_target = case when v_repo_changed then 'qorpera_edge' else publish_target end,$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_revoke_company_connector_secrets(uuid)'::regprocedure,
	array[
		$old$and connector_id in ('gmail', 'google_drive', 'github', 'bank')
	order by id$old$,
		$new$and connector_id in ('gmail', 'google_drive', 'github', 'bank', 'cloudflare')
	order by id$new$,
		$old$and connector_id in ('gmail', 'google_drive', 'github', 'bank')
		returning id$old$,
		$new$and connector_id in ('gmail', 'google_drive', 'github', 'bank', 'cloudflare')
		returning id$new$
	]
);

create function public.qorpera_review_surface_session(
	p_session_id uuid, p_action text, p_choice_id uuid, p_review jsonb
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_changes jsonb;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Membership required' using errcode = '42501';
	end if;
	select * into strict v_session from public.qorpera_surface_sessions where id = p_session_id;
	perform public.qorpera_assert_surface_member(v_session.profile_id, true);
	if p_action = 'choose_exploration' then
		perform 1 from public.qorpera_surface_explorations
		where id = p_choice_id and surface_id = v_session.surface_id and status = 'open' for update;
		if not found or p_choice_id is distinct from v_session.exploration_id then
			raise exception 'Exploration is no longer open' using errcode = '55000';
		end if;
		perform 1 from public.qorpera_surface_sessions where exploration_id = p_choice_id order by id for update;
	end if;
	select * into strict v_session from public.qorpera_surface_sessions where id = p_session_id for update;
	select * into strict v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
	perform 1 from public.qorpera_surface_changes where session_id = p_session_id order by seq, id for update;
	select jsonb_object_agg(c.id, jsonb_build_array(c.parent_sha, c.head_sha, c.status, c.option_group_key))
	into v_changes from public.qorpera_surface_changes c
	where c.session_id = p_session_id and c.status in ('staged', 'merging', 'conflicted');
	if v_surface.status <> 'active' or v_session.state not in ('ready', 'completed') or v_session.question is not null
		or v_changes is null
		or p_review is distinct from jsonb_build_object('branchHeadSha', v_session.branch_head_sha, 'changes', v_changes)
		or exists (
			select 1 from public.qorpera_surface_changes c
			where c.session_id = p_session_id and c.status in ('merging', 'conflicted')
				and (p_action <> 'choose_option' or c.id = p_choice_id or c.option_group_key is null)
		) then
		raise exception 'The versions changed. Check the preview and try again.' using errcode = '55000';
	end if;
	if p_action = 'choose_exploration' then
		return public.qorpera_choose_exploration(p_choice_id, p_session_id);
	elsif p_action = 'choose_option' then
		if not exists (select 1 from public.qorpera_surface_changes
			where session_id = p_session_id and id = p_choice_id and option_group_key is not null and status = 'staged') then
			raise exception 'Option is no longer open' using errcode = '55000';
		end if;
		return public.qorpera_choose_surface_change_option(p_choice_id);
	elsif p_action = 'approve_all' and p_choice_id is null and not v_surface.auto_publish then
		return public.qorpera_approve_session_all(p_session_id);
	end if;
	raise exception 'Invalid review action or publishing settings changed' using errcode = '55000';
end $$;

revoke all on function public.qorpera_review_surface_session(uuid,text,uuid,jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_review_surface_session(uuid,text,uuid,jsonb) to authenticated;

create function public.qorpera_surface_publish_snapshot(s public.qorpera_surfaces)
returns jsonb language sql stable set search_path = '' as $$
	select jsonb_build_object(
		'liveHeadSha', s.live_head_sha, 'repositoryKey', s.repository_key, 'repositorySubpath', s.repository_subpath,
		'defaultBranch', s.default_branch, 'publishTarget', s.publish_target, 'externalHostUrl', s.external_host_url
	)
$$;
revoke all on function public.qorpera_surface_publish_snapshot(public.qorpera_surfaces)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;

create function public.qorpera_publish_reviewed_surface(p_surface_id uuid, p_review jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_user uuid;
	v_repository text;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Membership required' using errcode = '42501';
	end if;
	select * into strict v_surface from public.qorpera_surfaces where id = p_surface_id for update;
	v_user := public.qorpera_assert_surface_member(v_surface.profile_id, true);
	if v_surface.status <> 'active' or v_surface.publish_status = 'publishing'
		or p_review is distinct from public.qorpera_surface_publish_snapshot(v_surface)
		or exists (
			select 1 from public.qorpera_surface_jobs
			where surface_id = p_surface_id and status in ('queued', 'running')
				and kind in ('land_change', 'undo_change', 'restore_history', 'publish_surface')
		) then
		raise exception 'The layers or publishing settings changed. Review them and try again.' using errcode = '55000';
	end if;
	if v_surface.source_kind <> 'code_repo' or v_surface.repository_key is null then
		return public.qorpera_publish_surface(p_surface_id);
	end if;
	if v_surface.live_head_sha is null or v_surface.live_head_sha !~ '^[a-f0-9]{40}$' then
		raise exception 'The website has no reviewed commit to publish' using errcode = '55000';
	end if;
	if v_surface.publish_target <> 'qorpera_edge' then
		select nullif(btrim(r.imported_from ->> 'repository'), '') into v_repository
		from public.qorpera_code_repositories r
		where r.profile_id = v_surface.profile_id
			and lower(r.owner || '/' || r.name) = lower(v_surface.repository_key)
			and r.imported_from ->> 'kind' = 'github' for share;
		if v_repository is null or v_surface.external_host_url is null then
			raise exception 'GitHub publishing is unavailable' using errcode = '55000';
		end if;
	end if;
	if v_surface.site_id is null then perform public.qorpera_surface_ensure_site(p_surface_id); end if;
	update public.qorpera_surfaces
	set publish_status = 'publishing', last_publish_error = null, last_publish_pr_number = null, updated_at = clock_timestamp()
	where id = p_surface_id returning * into v_surface;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload, requested_by_user_id)
	values (v_surface.profile_id, p_surface_id, 'publish_surface', jsonb_build_object(
		'repositoryKey', v_surface.repository_key, 'review', p_review, 'reviewedRepository', v_repository
	), v_user);
	return public.qorpera_surface_summary_json(v_surface);
end $$;

revoke all on function public.qorpera_publish_reviewed_surface(uuid,jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_publish_reviewed_surface(uuid,jsonb) to authenticated;

select pg_temp.ehcp_patch(
	'public.qorpera_publish_surface(uuid)'::regprocedure,
	array[
		$old$	if v_surface.source_kind = 'code_repo' and v_surface.repository_key is not null then$old$,
		$new$	if v_surface.publish_target <> 'qorpera_edge' or exists (
		select 1 from public.qorpera_surface_jobs
		where surface_id = p_surface_id and kind = 'publish_surface' and status in ('queued', 'running') and payload ? 'review'
	) then
		raise exception 'Review the website and its publishing target before publishing' using errcode = '55000';
	end if;
	if v_surface.source_kind = 'code_repo' and v_surface.repository_key is not null then$new$
	]
);

do $$
declare
	v_def text := pg_get_functiondef('public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure);
	v_anchor text := 'where id = v_queued_publish_id;';
begin
	if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 2 then
		raise exception 'Expected two surface merge publish updates';
	end if;
	execute replace(v_def, v_anchor, 'where id = v_queued_publish_id and not (payload ? ''review'');');
end $$;

select pg_temp.ehcp_patch(
	'public.qorpera_authorize_github_sync_credential(uuid,text,uuid,uuid,text,jsonb)'::regprocedure,
	array[
		$old$	if v_request.id is null or v_request.kind <> 'github_sync' or v_request.profile_id <> v_authority.profile_id then$old$,
		$new$	if v_request.id is null then
		select j.id, j.profile_id, r.environment_id, r.owner, r.name, j.requested_by_user_id,
			jsonb_build_object('op', case when s.publish_target = 'github_push' then 'push' else 'create_pr' end,
				'githubRepo', r.imported_from ->> 'repository')
		into v_request.id, v_request.profile_id, v_request.environment_id, v_request.owner, v_request.name,
			v_request.by_user_id, v_request.input
		from public.qorpera_surface_jobs j
		join public.qorpera_surfaces s on s.id = j.surface_id and s.profile_id = j.profile_id
		join public.qorpera_code_repositories r on r.profile_id = s.profile_id
			and lower(r.owner || '/' || r.name) = lower(s.repository_key)
		where j.id = p_request_id and j.profile_id = v_authority.profile_id
			and j.kind = 'publish_surface' and j.status = 'running'
			and j.payload ->> 'pinnedHeadSha' is null and j.payload ->> 'liveHeadSha' = s.live_head_sha
			and j.payload -> 'review' = public.qorpera_surface_publish_snapshot(s)
			and j.payload ->> 'reviewedRepository' = r.imported_from ->> 'repository'
			and j.lease_token = p_lease_token and j.lease_expires_at > clock_timestamp()
			and s.status = 'active' and s.source_kind = 'code_repo'
			and s.publish_target in ('github_pr', 'github_push') and s.external_host_url is not null
			and r.imported_from ->> 'kind' = 'github'
			and lower(r.imported_from ->> 'repository') = lower((p_repository ->> 'owner') || '/' || (p_repository ->> 'name'))
			and (p_repository ->> 'baseBranch' = s.default_branch or (
				s.publish_target = 'github_pr'
				and p_repository ->> 'baseBranch' = 'qorpera/' || left(s.slug, 32) || '-' || left(j.payload ->> 'liveHeadSha', 8)
			))
		for share of j, s, r;
		if not found then
			raise exception 'coding session is unavailable to this broker' using errcode = '42501';
		end if;
		v_request.by_kind := 'member';
	elsif v_request.kind <> 'github_sync' or v_request.profile_id <> v_authority.profile_id then$new$,
		$old$	end if;
	if v_request.state <> 'running'$old$,
		$new$	elsif v_request.state <> 'running'$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_company_site_hosting(uuid)'::regprocedure,
	array[
		$old$				'isPublic', site.is_public,$old$,
		$new$				'isPublic', site.is_public,
				'offlineMessage', site.offline_message,$new$,
		$old$						'isApex', dom.is_apex,
						'isPrimary', dom.is_primary,
						'status', dom.status,$old$,
		$new$						'isApex', dom.is_apex,
						'isPrimary', dom.is_primary,
						'proxied', dom.proxied,
						'status', dom.status,$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_web_edge_snapshot()'::regprocedure,
	array[
		$old$				'taken_down', site.taken_down_at is not null,$old$,
		$new$				'taken_down', site.taken_down_at is not null,
				'offline_message', site.offline_message,$new$,
		$old$				'is_apex', dom.is_apex,
				'is_primary', dom.is_primary,$old$,
		$new$				'is_apex', dom.is_apex,
				'is_primary', dom.is_primary,
				'proxied', dom.proxied,$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure,
	array[
		$old$		'defaultBranch', p_surface.default_branch,$old$,
		$new$		'defaultBranch', p_surface.default_branch,
		'externalHostUrl', p_surface.external_host_url,
		'externalHostProvider', p_surface.external_host_provider,
		'publishTarget', p_surface.publish_target,
		'lastPublishPrNumber', p_surface.last_publish_pr_number,$new$
	]
);

select pg_temp.ehcp_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	array[
		$old$		select j.id, surf.live_head_sha
		from candidate_publishes cp$old$,
		$new$		select j.id, surf.live_head_sha,
			case when j.payload ? 'review' then
				(j.payload -> 'review') is not distinct from public.qorpera_surface_publish_snapshot(surf)
				and surf.status = 'active' and j.payload ->> 'pinnedHeadSha' is null
				and (surf.publish_target = 'qorpera_edge' or exists (
					select 1 from public.qorpera_code_repositories r
					where r.profile_id = surf.profile_id
						and lower(r.owner || '/' || r.name) = lower(surf.repository_key)
						and r.imported_from ->> 'kind' = 'github'
						and r.imported_from ->> 'repository' = j.payload ->> 'reviewedRepository'
				))
			else surf.publish_target = 'qorpera_edge' end as verified
		from candidate_publishes cp$new$,
		$old$		for update of j, surf skip locked
	),
	claimed as (
		update public.qorpera_surface_jobs j
		set
			status = 'running',
			attempts = j.attempts + 1,
			lease_expires_at = v_lease,
			lease_token = extensions.gen_random_uuid(),
			payload = (coalesce(j.payload, '{}'::jsonb) - 'liveHeadSha' - 'requestedHeadSha')$old$,
		$new$		for update of j, surf skip locked
	),
	stale as (
		update public.qorpera_surface_jobs j
		set status = 'failed', completed_at = v_now, updated_at = v_now,
			error_detail = 'The layers or publishing settings changed. Review them and try again.'
		from picked where j.id = picked.id and picked.verified is not true
		returning j.surface_id, j.id, j.error_detail
	),
	stopped as (
		update public.qorpera_surfaces s
		set publish_status = case when exists (
				select 1 from public.qorpera_surface_jobs pending
				where pending.surface_id = s.id and pending.id <> stale.id and pending.kind = 'publish_surface'
					and pending.status in ('queued', 'running')
			) then 'publishing' else 'failed' end,
			last_publish_error = stale.error_detail, updated_at = v_now
		from stale where s.id = stale.surface_id
	),
	claimed as (
		update public.qorpera_surface_jobs j
		set
			status = 'running',
			attempts = j.attempts + 1,
			lease_expires_at = v_lease,
			lease_token = extensions.gen_random_uuid(),
			payload = (coalesce(j.payload, '{}'::jsonb) - 'liveHeadSha' - 'requestedHeadSha')$new$,
		$old$					'claimedAt', v_now
				),
			updated_at = v_now
		from picked
		where j.id = picked.id$old$,
		$new$					'claimedAt', v_now
				),
			updated_at = v_now
		from picked
		where j.id = picked.id and picked.verified$new$,
		$old$				'siteId', surf.site_id,
				'liveHeadSha', coalesce(nullif(j.payload ->> 'pinnedHeadSha', ''), surf.live_head_sha),
				'payload', j.payload$old$,
		$new$				'siteId', surf.site_id,
				'surfaceSlug', surf.slug,
				'surfaceTitle', surf.title,
				'publishTarget', surf.publish_target,
				'externalHostUrl', surf.external_host_url,
				'githubRepository', (
					select nullif(btrim(coalesce(r.imported_from ->> 'repository', '')), '')
					from public.qorpera_code_repositories as r
					where r.profile_id = surf.profile_id
						and lower(r.owner || '/' || r.name) = lower(coalesce(surf.repository_key, ''))
						and r.imported_from ->> 'kind' = 'github'
					limit 1
				),
				'liveHeadSha', coalesce(nullif(j.payload ->> 'pinnedHeadSha', ''), surf.live_head_sha),
				'payload', j.payload$new$
	]
);

create function public.qorpera_surface_complete_publish(
	p_job_id uuid,
	p_status text,
	p_published_head_sha text,
	p_error_detail text,
	p_lease_token uuid,
	p_pr_number integer
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_result jsonb;
begin
	if p_status is distinct from 'published' or p_pr_number is null or p_pr_number < 1
		or p_lease_token is null or p_published_head_sha is null then
		raise exception 'Invalid pull request completion' using errcode = '22023';
	end if;
	v_result := public.qorpera_surface_complete_publish(
		p_job_id, p_status, p_published_head_sha, p_error_detail, p_lease_token
	);
	update public.qorpera_surfaces s
	set last_publish_pr_number = p_pr_number
	from public.qorpera_surface_jobs j
	where j.id = p_job_id and j.surface_id = s.id and s.publish_target = 'github_pr'
		and j.payload ->> 'liveHeadSha' = p_published_head_sha;
	if not found then
		raise exception 'Pull request does not match the publish job' using errcode = '22023';
	end if;
	return v_result;
end $$;

revoke all on function public.qorpera_surface_complete_publish(uuid,text,text,text,uuid,integer)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_surface_complete_publish(uuid,text,text,text,uuid,integer) to service_role;

create function public.qorpera_set_surface_external_host(
	p_surface_id uuid,
	p_external_host_url text default null,
	p_external_host_provider text default null,
	p_publish_target text default 'qorpera_edge'
)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_role public.qorpera_profile_role;
	v_url text := nullif(btrim(coalesce(p_external_host_url, '')), '');
	v_provider text;
	v_target text := lower(btrim(coalesce(p_publish_target, 'qorpera_edge')));
	v_rest text;
	v_slash integer;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Only founders and admins manage surface hosting' using errcode = '42501';
	end if;
	if p_surface_id is null then
		raise exception 'Surface is required' using errcode = '22023';
	end if;
	select surf.* into v_surface from public.qorpera_surfaces as surf where surf.id = p_surface_id for update;
	if not found or v_surface.status = 'archived' then
		raise exception 'Surface not found' using errcode = 'P0002';
	end if;
	v_role := public.qorpera_member_role(v_surface.profile_id);
	if v_role is null or v_role not in ('owner', 'admin') then
		raise exception 'Only founders and admins manage surface hosting' using errcode = '42501';
	end if;
	if v_surface.source_kind <> 'code_repo' or v_surface.archetype <> 'live_build' then
		raise exception 'External host applies to code-backed surfaces only' using errcode = '22023';
	end if;
	if v_url is not null then
		if lower(left(v_url, 8)) <> 'https://' then
			raise exception 'EXTERNAL_HOST_URL_INVALID' using errcode = '22023';
		end if;
		v_rest := substr(v_url, 9);
		v_slash := strpos(v_rest, '/');
		if v_slash = 0 then
			v_url := 'https://' || lower(v_rest);
		elsif v_slash = char_length(v_rest) then
			v_url := 'https://' || lower(left(v_rest, v_slash - 1));
		else
			v_url := 'https://' || lower(left(v_rest, v_slash - 1)) || substr(v_rest, v_slash);
		end if;
		if not public.qorpera_surface_external_host_url_valid(v_url) then
			raise exception 'EXTERNAL_HOST_URL_INVALID' using errcode = '22023';
		end if;
		v_provider := lower(btrim(coalesce(nullif(p_external_host_provider, ''), 'custom')));
		if v_provider not in ('cloudflare', 'vercel', 'custom') then
			raise exception 'EXTERNAL_HOST_PROVIDER_INVALID' using errcode = '22023';
		end if;
	else
		v_provider := null;
	end if;
	if v_target not in ('qorpera_edge', 'github_pr', 'github_push') then
		raise exception 'PUBLISH_TARGET_INVALID' using errcode = '22023';
	end if;
	if exists (
		select 1 from public.qorpera_surface_jobs j
		where j.surface_id = v_surface.id and j.status in ('queued', 'running')
			and j.kind in ('land_change', 'undo_change', 'restore_history', 'publish_surface')
	) then
		raise exception 'Wait for pending merge or publish jobs to finish before changing hosting' using errcode = '55000';
	end if;
	if v_target <> 'qorpera_edge' and (v_url is null or not exists (
		select 1 from public.qorpera_code_repositories r
		where r.profile_id = v_surface.profile_id
			and lower(r.owner || '/' || r.name) = lower(v_surface.repository_key)
			and r.imported_from ->> 'kind' = 'github'
			and nullif(btrim(r.imported_from ->> 'repository'), '') is not null
	)) then
		raise exception 'Connect a host and an imported GitHub repository before publishing to GitHub' using errcode = '22023';
	end if;
	update public.qorpera_surfaces
	set external_host_url = v_url,
		external_host_provider = v_provider,
		publish_target = v_target,
		auto_publish = v_target = 'qorpera_edge' and auto_publish,
		last_publish_pr_number = null,
		updated_at = clock_timestamp()
	where id = v_surface.id
	returning * into v_surface;
	return public.qorpera_surface_summary_json(v_surface);
end $$;

revoke all on function public.qorpera_set_surface_external_host(uuid, text, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker, qorpera_site_relay;
grant execute on function public.qorpera_set_surface_external_host(uuid, text, text, text)
	to authenticated;

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where pronamespace = 'public'::regnamespace
			and (
				oid in (select oid from ehcp_before)
				or proname in (
					'qorpera_add_company_site_domain',
					'qorpera_set_company_site_access',
					'qorpera_set_surface_external_host',
					'qorpera_review_surface_session',
					'qorpera_publish_reviewed_surface',
					'qorpera_surface_publish_snapshot'
				)
			)
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker', 'qorpera_site_relay') then
			raise exception '20260930965000 function has an API owner: %', v_owner;
		end if;
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join ehcp_before as b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930965000 changed pg_proc metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.ehcp_patch(regprocedure, text[]);
drop function pg_temp.ehcp_apply(text, text, text[]);
drop table ehcp_before;

-- BEGIN GENERATED CONNECTOR CATALOG (scripts/generate-cloud-connector-catalog.mjs)
-- Catalog version 1: 35 operations.
create temporary table qorpera_connector_catalog_release (like public.qorpera_cloud_connector_operations including defaults);
insert into pg_temp.qorpera_connector_catalog_release
	(connector_id,operation_id,version,tool_name,description,input_schema,destination_origin,credential_name,adapter_sha256)
values
	('github','list_repositories',1,'github_list_repositories','List repositories the connected GitHub account can reach (own, collaborator and organization repositories), newest activity first. Optional query filters by name or description.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum repositories to return (default 20).","minimum":1,"maximum":50},"query":{"type":"string","description":"Case-insensitive text to match in the full name or description.","maxLength":200}},"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','e22064f153d4b6262ace9589b0c6e12789a7b047a9b30b4e9ceb93c37c8d0e8e'),
	('github','search_issues',1,'github_search_issues','Search issues and pull requests with GitHub search syntax, for example ''repo:acme/roadmap is:issue is:open label:bug''. Returns number, title, state, repository and author.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum results (default 20).","minimum":1,"maximum":50},"query":{"type":"string","description":"GitHub issue search query.","minLength":1,"maxLength":256}},"required":["query"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','f4698f8fcd785a21b06a0f6bd323dc38c03ccc0659abfda0ad8c54506dfa692c'),
	('github','get_issue',1,'github_get_issue','Read one issue or pull request conversation: title, body, state, labels, author, and the first comments.','{"type":"object","properties":{"comment_limit":{"type":"integer","description":"Comments to include (default 10).","minimum":0,"maximum":50},"number":{"type":"integer","description":"Issue or pull request number.","minimum":1,"maximum":999999999},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","number"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','4dcf1a3c0b9d26c2a9d69419de816868d9747364131c27f17270d7704240bd24'),
	('github','create_issue',1,'github_create_issue','Create a new issue in a repository. This is visible to everyone with access to the repository.','{"type":"object","properties":{"body":{"type":"string","description":"Issue body in Markdown.","maxLength":20000},"labels":{"type":"array","description":"Existing label names to apply.","items":{"type":"string","minLength":1,"maxLength":50},"maxItems":10},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"},"title":{"type":"string","description":"Issue title.","minLength":1,"maxLength":256}},"required":["owner","repository","title"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','f8757ca2e1d89e853b3bd5ad456f96a66a52748e4550dbbc8ca10b081c904e65'),
	('github','create_issue_comment',1,'github_comment_on_issue','Add a comment to an issue or pull request conversation. Notifies its participants.','{"type":"object","properties":{"body":{"type":"string","description":"Comment body in Markdown.","minLength":1,"maxLength":20000},"number":{"type":"integer","description":"Issue or pull request number.","minimum":1,"maximum":999999999},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","number","body"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','b502a15f55cdf26998926d7c818c371a3e25c92ea8fa10db710e8e6cfb299ca7'),
	('github','read_file',1,'github_read_file','Read a text file from a repository at a branch, tag or commit (default branch when omitted). Large or binary files return metadata only.','{"type":"object","properties":{"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"path":{"type":"string","description":"File path inside the repository.","minLength":1,"maxLength":1024},"ref":{"type":"string","description":"Branch, tag or commit SHA.","minLength":1,"maxLength":256},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","path"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','68f503b5997ffcbe3e581e614921fccb3451726274ce1b4462eeb14cbef35562'),
	('github','get_pull_request',1,'github_get_pull_request','Read one pull request: title, body, state, branches, mergeability, review decision counts and the changed files.','{"type":"object","properties":{"number":{"type":"integer","description":"Issue or pull request number.","minimum":1,"maximum":999999999},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","number"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','bdb1d2b4d6bb40a48632cb9ac19b6deb6f6d5bbcbe8d5e8da23c56e6dda0a78b'),
	('github','create_repository',1,'github_create_repository','Create a new repository in the connected GitHub account, or in an organization that account belongs to (owner). It is private unless private is false; a public repository is visible to everyone on the internet. By default it starts with a README, so it has a default branch. A refusal says when the name is taken or when the GitHub connection must be connected again with permission to create repositories.','{"type":"object","properties":{"auto_init":{"type":"boolean","description":"Default true: start with a README. false creates an empty repository."},"description":{"type":"string","description":"Short description shown on GitHub.","maxLength":350},"name":{"type":"string","description":"Name of the new repository, without the owner: letters, digits, - _ and .","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"},"owner":{"type":"string","description":"Organization to create it in. Omit it, or give the connected account''s own login, for the connected account itself.","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"private":{"type":"boolean","description":"Default true. false makes the repository public: anyone on the internet can see it."}},"required":["name"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','8e23a0300b406bb2e8c1b3aac0deb90332601aaa2efbdee882563f77c9abd051'),
	('github','list_pull_requests',1,'github_list_pull_requests','List pull requests in a repository, optionally filtered by state (open, closed, all), head branch, or base branch.','{"type":"object","properties":{"base":{"type":"string","description":"Optional base branch name filter.","minLength":1,"maxLength":200},"head":{"type":"string","description":"Optional head branch filter in ''owner:branch'' or branch form.","minLength":1,"maxLength":256},"limit":{"type":"integer","description":"Maximum pull requests to return (default 20).","minimum":1,"maximum":50},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"},"state":{"type":"string","description":"Filter by pull request state (default open).","enum":["open","closed","all"]}},"required":["owner","repository"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','2fec2cd46850c1aadc118f3a3ff7d6685231d98943e8f1462aae42a2b21fde28'),
	('github','create_pull_request',1,'github_create_pull_request','Open a new pull request in a repository from head branch into base branch. Visible to everyone with access to the repository.','{"type":"object","properties":{"base":{"type":"string","description":"Target branch to merge into.","minLength":1,"maxLength":200},"body":{"type":"string","description":"Pull request description in Markdown.","maxLength":20000},"draft":{"type":"boolean","description":"Open as a draft pull request when true."},"head":{"type":"string","description":"Branch containing the changes.","minLength":1,"maxLength":256},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"},"title":{"type":"string","description":"Pull request title.","minLength":1,"maxLength":256}},"required":["owner","repository","title","head","base"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','69804f5309cc3597774f976a67cd0fd74329acc9a1c42bda6b324df6393cbfc5'),
	('github','update_pull_request',1,'github_update_pull_request','Update an existing pull request''s title, body, base branch, or state (open or closed). Does not merge pull requests.','{"type":"object","properties":{"base":{"type":"string","description":"Updated target base branch.","minLength":1,"maxLength":200},"body":{"type":"string","description":"Updated pull request description in Markdown.","maxLength":20000},"number":{"type":"integer","description":"Issue or pull request number.","minimum":1,"maximum":999999999},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"},"state":{"type":"string","description":"Set pull request state to open or closed.","enum":["open","closed"]},"title":{"type":"string","description":"Updated pull request title.","minLength":1,"maxLength":256}},"required":["owner","repository","number"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','159d6065ed973c40df8bbb14dbf15ac3272e2c0652c2b2b0812fd822a4ea3879'),
	('github','list_pull_request_reviews',1,'github_list_pull_request_reviews','List reviews submitted on a pull request: reviewer, state, commit SHA, timestamp, and summary.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum reviews to return (default 20).","minimum":1,"maximum":50},"number":{"type":"integer","description":"Issue or pull request number.","minimum":1,"maximum":999999999},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","number"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','256db23d23ea62635bd9e6461ea79dad112a3bde1b90df2f827c56ccd550c87c'),
	('github','list_check_runs',1,'github_list_check_runs','List CI check runs for a branch, tag, or commit SHA in a repository: name, status, conclusion, and details link.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum check runs to return (default 30).","minimum":1,"maximum":100},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"ref":{"type":"string","description":"Commit SHA, branch name, or tag.","minLength":1,"maxLength":256},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository","ref"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','cde55c38874cbd93c59c25ca26b82fe2b998d631901b3d2ab0551bd4300adfda'),
	('github','list_branches',1,'github_list_branches','List branches in a repository with each branch''s head commit SHA and protection status.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum branches to return (default 30).","minimum":1,"maximum":100},"owner":{"type":"string","description":"Repository owner (user or organization login).","minLength":1,"maxLength":39,"pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$"},"repository":{"type":"string","description":"Repository name without the owner.","minLength":1,"maxLength":100,"pattern":"^[A-Za-z0-9_.-]{1,100}$"}},"required":["owner","repository"],"additionalProperties":false}'::jsonb,'https://api.github.com','access_token','1ad595f309e332f8850d4f2fa21a3fa4e24687b740c637adde0429d451a819a5'),
	('gmail','get_profile',1,'gmail_get_profile','Get the connected mailbox email_address. Use this trusted address as from when showing an email draft with ask_member surface draft; never invent the sender.','{"type":"object","properties":{},"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','b576d87499f41ef102fe12039fe395a5732d2d939893ef925d57c52637ea55b4'),
	('gmail','create_draft',1,'gmail_create_draft','Save an unsent draft in the connected Gmail mailbox. For an email to review in this conversation, use ask_member surface draft instead; its Save to Gmail button persists the draft. Use this operation when the member explicitly requests a Gmail-saved draft. Requires reconnecting older connections to grant draft access. Reuse the same idempotencyKey on retry; never blindly repeat a creation with an uncertain result.','{"type":"object","properties":{"body":{"type":"string","description":"Complete plain-text body.","minLength":1,"maxLength":50000},"cc":{"type":"array","description":"Cc email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"maxItems":20},"reply_to_message_id":{"type":"string","description":"Gmail message id being answered, not a draft id.","minLength":1,"maxLength":64},"subject":{"type":"string","description":"Subject line.","minLength":1,"maxLength":512},"to":{"type":"array","description":"Recipient email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"minItems":1,"maxItems":20}},"required":["to","subject","body"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','2408d28a058a80f7a7c3a86f2d18f9fb6129a671a4933a5a847491859b1a7a18'),
	('gmail','update_draft',1,'gmail_update_draft','Replace the complete content of an existing Gmail draft without sending it. Supply every recipient, subject and body to retain. The stable draft_id is unchanged but message_id changes.','{"type":"object","properties":{"body":{"type":"string","description":"Complete plain-text body.","minLength":1,"maxLength":50000},"cc":{"type":"array","description":"Cc email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"maxItems":20},"draft_id":{"type":"string","description":"Stable Gmail draft id returned by create_draft.","minLength":1,"maxLength":128},"reply_to_message_id":{"type":"string","description":"Gmail message id being answered, not a draft id.","minLength":1,"maxLength":64},"subject":{"type":"string","description":"Subject line.","minLength":1,"maxLength":512},"to":{"type":"array","description":"Recipient email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"minItems":1,"maxItems":20}},"required":["draft_id","to","subject","body"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','1b7357bea6af450211be5feeed0550fd8df2e22d9510cf91f66029cb30431af7'),
	('gmail','delete_draft',1,'gmail_delete_draft','Permanently discard an unsent Gmail draft identified by draft_id. Does not send an email.','{"type":"object","properties":{"draft_id":{"type":"string","description":"Stable Gmail draft id returned by create_draft.","minLength":1,"maxLength":128}},"required":["draft_id"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','dba1105387234ccc09b554ea033f1a13e3da583821ba92d3b1720e6331724e53'),
	('gmail','send_draft',1,'gmail_send_draft','Send an existing Gmail draft with the exact complete content supplied here, atomically replacing its content on send. The email leaves immediately and Gmail removes the draft. A request to draft is not permission to send: present ask_member surface draft for review. Reuse the same idempotencyKey on retry and do not resend an uncertain outcome under another key.','{"type":"object","properties":{"body":{"type":"string","description":"Complete plain-text body.","minLength":1,"maxLength":50000},"cc":{"type":"array","description":"Cc email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"maxItems":20},"draft_id":{"type":"string","description":"Stable Gmail draft id returned by create_draft.","minLength":1,"maxLength":128},"reply_to_message_id":{"type":"string","description":"Gmail message id being answered, not a draft id.","minLength":1,"maxLength":64},"subject":{"type":"string","description":"Subject line.","minLength":1,"maxLength":512},"to":{"type":"array","description":"Recipient email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"minItems":1,"maxItems":20}},"required":["draft_id","to","subject","body"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','2be1d9f03432a387a2db75bffdd865643876ae324696f3e1586f6c1cd641d8c6'),
	('gmail','search_messages',1,'gmail_search_messages','Search the connected mailbox with Gmail search syntax, for example ''from:anna@example.com newer_than:7d is:unread''. Returns sender, recipients, subject, date and a snippet per message.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum messages to return (default 10).","minimum":1,"maximum":25},"query":{"type":"string","description":"Gmail search query. Empty lists the newest messages.","maxLength":512}},"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','249cadae2ffed50551d1bf67418e70115f5f2bc4cce695a4415c450ff5dd2209'),
	('gmail','read_message',1,'gmail_read_message','Read one email: headers, the plain-text body (HTML is reduced to text) and the list of attachments. Attachments are not downloaded.','{"type":"object","properties":{"message_id":{"type":"string","description":"Gmail message id from a search.","minLength":1,"maxLength":64}},"required":["message_id"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','25447eea32d68dc4db19aeb2bb6e6bff9acc0b8c2b686180dd7d118f0efe1e10'),
	('gmail','read_thread',1,'gmail_read_thread','Read a conversation thread: each message''s sender, date, subject and a shortened plain-text body.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum messages to include (default 10).","minimum":1,"maximum":20},"thread_id":{"type":"string","description":"Gmail thread id from a search.","minLength":1,"maxLength":64}},"required":["thread_id"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','8cc0ea6f8314c937ef5842d366489d34674f4a0a1acb752560665ab81729476e'),
	('gmail','send_message',1,'gmail_send_message','Send an email from the connected mailbox. Provide reply_to_message_id to answer inside an existing conversation. The email leaves the company immediately.','{"type":"object","properties":{"body":{"type":"string","description":"Plain-text body.","minLength":1,"maxLength":50000},"cc":{"type":"array","description":"Cc email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"maxItems":20},"reply_to_message_id":{"type":"string","description":"Gmail message id being answered; the reply joins that thread.","minLength":1,"maxLength":64},"subject":{"type":"string","description":"Subject line.","minLength":1,"maxLength":512},"to":{"type":"array","description":"Recipient email addresses.","items":{"type":"string","minLength":3,"maxLength":254},"minItems":1,"maxItems":20}},"required":["to","subject","body"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','1a31412ee908d124a0b87e06a91535ad45227299f8bd57fd6eb696d3ec7a7904'),
	('gmail','list_messages',1,'gmail_list_messages','List or search Gmail messages with pagination and optional label filters (such as INBOX, STARRED, TRASH, SPAM, or UNREAD). Returns sender, recipients, subject, date, labels, is_starred, parsed unsubscribe options, snippet, and next_page_token.','{"type":"object","properties":{"include_spam_trash":{"type":"boolean","description":"Include messages in Spam and Trash (default false)."},"label_ids":{"type":"array","description":"Optional Gmail label ids to require, such as [''INBOX''], [''STARRED''], or [''TRASH''].","items":{"type":"string","minLength":1,"maxLength":64},"maxItems":10},"limit":{"type":"integer","description":"Maximum messages to return per page (default 25, max 50).","minimum":1,"maximum":50},"page_token":{"type":"string","description":"next_page_token from an earlier gmail_list_messages call.","minLength":1,"maxLength":256},"query":{"type":"string","description":"Optional Gmail search query.","maxLength":512}},"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','a0beac2da123510ec747402e7b8f61c3b67e600e295ad4d1e4bf39e0986ffa2d'),
	('gmail','update_messages',1,'gmail_update_messages','Perform reversible inbox actions on up to 50 Gmail messages at once: trash, untrash, archive (remove from Inbox), move_to_inbox, star, unstar, mark_read, mark_unread, or spam. Messages moved to Trash stay recoverable in Gmail Trash for 30 days (permanent deletion is not offered). Requires reconnecting older Gmail connections to grant modify access.','{"type":"object","properties":{"action":{"type":"string","description":"Reversible action to apply to all listed messages.","enum":["trash","untrash","archive","move_to_inbox","star","unstar","mark_read","mark_unread","spam"]},"message_ids":{"type":"array","description":"Gmail message ids to update (1 to 50).","items":{"type":"string","minLength":1,"maxLength":64},"minItems":1,"maxItems":50}},"required":["message_ids","action"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','77a556e413393f35fb93fc47745b66e80915029bc56ec1447a84b24acced9af8'),
	('gmail','block_sender',1,'gmail_block_sender','Block or unblock an email sender (exact email address or @domain) in Gmail by creating or removing a filter that automatically sends future messages from that sender to Trash and removes them from Inbox. Optionally moves up to 50 existing messages from that sender to Trash (default true). Requires reconnecting older Gmail connections to grant Gmail settings and modify access.','{"type":"object","properties":{"sender":{"type":"string","description":"Email address (news@example.com) or domain (@example.com) to block or unblock.","minLength":3,"maxLength":254},"trash_existing":{"type":"boolean","description":"When blocking, also move up to 50 existing non-trashed messages from this sender to Trash (default true)."},"unblock":{"type":"boolean","description":"When true, removes matching Gmail block filters for this sender instead of blocking (default false)."}},"required":["sender"],"additionalProperties":false}'::jsonb,'https://gmail.googleapis.com','refresh_token','018c311cf7de5b312121cb98cda7236582b21ecaf4da6096e573e3c0647491db'),
	('google_drive','search_files',1,'google_drive_search_files','Find files and folders in the connected Google Drive (including shared drives) by name, optionally inside one folder. Returns id, name, type, last modified and a link.','{"type":"object","properties":{"folder_id":{"type":"string","description":"Only direct children of this folder.","minLength":1,"maxLength":128},"limit":{"type":"integer","description":"Maximum files to return (default 20).","minimum":1,"maximum":50},"query":{"type":"string","description":"Text the file name must contain. Empty lists recent files.","maxLength":256}},"additionalProperties":false}'::jsonb,'https://www.googleapis.com','refresh_token','8c125c1d9cf126acbcc329314e89f30cf0feffd4f0d5fed6b148fac924b996fd'),
	('google_drive','read_file',1,'google_drive_read_file','Read a file''s text. Google Docs, Sheets and Slides are exported as plain text or CSV; text files are read directly; other files return metadata only.','{"type":"object","properties":{"file_id":{"type":"string","description":"Drive file id from a search.","minLength":1,"maxLength":128},"max_chars":{"type":"integer","description":"Maximum characters of text to return (default 5000).","minimum":200,"maximum":20000}},"required":["file_id"],"additionalProperties":false}'::jsonb,'https://www.googleapis.com','refresh_token','8b5839d204083b9a70ae89923a1a57f9081ee6db5dfd0813aeff85add5ece590'),
	('google_drive','create_file',1,'google_drive_create_file','Create a new file with text content in the connected Google Drive, optionally inside a folder. Use the Google Docs type to create an editable document from the text.','{"type":"object","properties":{"content":{"type":"string","description":"Text content.","maxLength":60000},"folder_id":{"type":"string","description":"Parent folder id.","minLength":1,"maxLength":128},"mime_type":{"type":"string","description":"File type (default text/plain).","enum":["text/plain","text/markdown","text/csv","application/json","application/vnd.google-apps.document"]},"name":{"type":"string","description":"File name.","minLength":1,"maxLength":256}},"required":["name","content"],"additionalProperties":false}'::jsonb,'https://www.googleapis.com','refresh_token','fc53514b74dc4477de6d140ee6ac6f9ee434f435ae14c3ab8747c819d015fe39'),
	('google_drive','update_file',1,'google_drive_update_file','Replace the content of an existing text file or Google Doc with new text. The previous content is kept in Drive''s version history.','{"type":"object","properties":{"content":{"type":"string","description":"New text content.","maxLength":60000},"file_id":{"type":"string","description":"Drive file id.","minLength":1,"maxLength":128}},"required":["file_id","content"],"additionalProperties":false}'::jsonb,'https://www.googleapis.com','refresh_token','61d52e5b60b2dd11cb09dbef5d2c6a61ee78dcce725a77c97f07dd6c78199b81'),
	('cloudflare','list_zones',1,'cloudflare_list_zones','List DNS zones accessible with the connected Cloudflare API token. Optional name filters by exact domain name such as ''qorpera.com''.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum zones to return (default 20).","minimum":1,"maximum":50},"name":{"type":"string","description":"Exact zone domain name filter.","minLength":3,"maxLength":253}},"additionalProperties":false}'::jsonb,'https://api.cloudflare.com','access_token','9d70fd087f6f4b8027e4ee9417c566cc574abae58417dea4aadc252aab7134ea'),
	('cloudflare','list_dns_records',1,'cloudflare_list_dns_records','List DNS records in a Cloudflare zone, optionally filtered by record type (A, AAAA, CNAME, TXT, MX, NS, CAA) or hostname.','{"type":"object","properties":{"limit":{"type":"integer","description":"Maximum records to return (default 50).","minimum":1,"maximum":100},"name":{"type":"string","description":"Fully-qualified hostname filter.","minLength":1,"maxLength":255},"type":{"type":"string","description":"DNS record type filter.","enum":["A","AAAA","CNAME","TXT","MX","NS","CAA"]},"zone_id":{"type":"string","description":"Cloudflare zone identifier (32-character hex id).","minLength":32,"maxLength":32,"pattern":"^[0-9a-fA-F]{32}$"}},"required":["zone_id"],"additionalProperties":false}'::jsonb,'https://api.cloudflare.com','access_token','969914cbe13692daba8f8626137077520bb028046a2efb5aaee012d88bd46868'),
	('cloudflare','upsert_dns_record',1,'cloudflare_upsert_dns_record','Create a DNS record in a Cloudflare zone, or replace an existing record when record_id is given. Supports orange-cloud proxy toggle on A, AAAA and CNAME records.','{"type":"object","properties":{"comment":{"type":"string","description":"Optional short operator note stored on the record.","maxLength":100},"content":{"type":"string","description":"Record value such as an IP address, target hostname, or TXT string.","minLength":1,"maxLength":512},"name":{"type":"string","description":"Record hostname such as ''qorpera.com'' or ''_qorpera.qorpera.com''.","minLength":1,"maxLength":255},"proxied":{"type":"boolean","description":"Enable Cloudflare orange-cloud proxy (only applies to A, AAAA and CNAME)."},"record_id":{"type":"string","description":"Existing Cloudflare DNS record id to update; omit to create a new record.","minLength":32,"maxLength":32,"pattern":"^[0-9a-fA-F]{32}$"},"ttl":{"type":"integer","description":"TTL in seconds (1 for automatic).","minimum":1,"maximum":86400},"type":{"type":"string","description":"DNS record type.","enum":["A","AAAA","CNAME","TXT","MX","NS","CAA"]},"zone_id":{"type":"string","description":"Cloudflare zone identifier (32-character hex id).","minLength":32,"maxLength":32,"pattern":"^[0-9a-fA-F]{32}$"}},"required":["zone_id","type","name","content"],"additionalProperties":false}'::jsonb,'https://api.cloudflare.com','access_token','26d4d424360e1515b59c0b423b79c934f9c8637fb8e156c8b90f4e7c4092b291'),
	('cloudflare','purge_cache',1,'cloudflare_purge_cache','Purge cached responses on a Cloudflare zone, either for specific HTTPS URLs or for the entire zone when purge_everything is true.','{"type":"object","properties":{"files":{"type":"array","description":"Up to 30 exact HTTPS URLs to purge from Cloudflare cache.","items":{"type":"string","minLength":12,"maxLength":512},"maxItems":30},"purge_everything":{"type":"boolean","description":"Set true to purge all cached content in the zone."},"zone_id":{"type":"string","description":"Cloudflare zone identifier (32-character hex id).","minLength":32,"maxLength":32,"pattern":"^[0-9a-fA-F]{32}$"}},"required":["zone_id"],"additionalProperties":false}'::jsonb,'https://api.cloudflare.com','access_token','b0272dcff0dfe5b5f4982a1241e01783dd40e0a32a28a31ed7d000f1b133c3ce'),
	('cloudflare','zone_analytics',1,'cloudflare_zone_analytics','Read daily traffic analytics for a Cloudflare zone (requests, page views, unique visitors, bandwidth, cache hit volume and threats) for the last 1 to 30 days.','{"type":"object","properties":{"days":{"type":"integer","description":"Number of trailing days to return (default 7).","minimum":1,"maximum":30},"zone_id":{"type":"string","description":"Cloudflare zone identifier (32-character hex id).","minLength":32,"maxLength":32,"pattern":"^[0-9a-fA-F]{32}$"}},"required":["zone_id"],"additionalProperties":false}'::jsonb,'https://api.cloudflare.com','access_token','0a0ca7c5bada75b35b5089aa268c102c38862709e877321a53531a1724201ecc');
do $$ begin
	if exists (select 1 from pg_temp.qorpera_connector_catalog_release as proposed
		join public.qorpera_cloud_connector_operations as existing using (connector_id,operation_id,version)
		where row(proposed.connector_id,proposed.operation_id,proposed.version,proposed.tool_name,proposed.description,proposed.input_schema,proposed.destination_origin,proposed.credential_name,proposed.adapter_sha256)
			is distinct from row(existing.connector_id,existing.operation_id,existing.version,existing.tool_name,existing.description,existing.input_schema,existing.destination_origin,existing.credential_name,existing.adapter_sha256)) then
		raise exception 'Existing connector operation changed without a new version';
	end if;
end $$;
insert into public.qorpera_cloud_connector_operations (connector_id,operation_id,version,tool_name,description,input_schema,destination_origin,credential_name,adapter_sha256)
select connector_id,operation_id,version,tool_name,description,input_schema,destination_origin,credential_name,adapter_sha256 from pg_temp.qorpera_connector_catalog_release
on conflict (connector_id,operation_id,version) do nothing;
drop table pg_temp.qorpera_connector_catalog_release;
-- END GENERATED CONNECTOR CATALOG

commit;
