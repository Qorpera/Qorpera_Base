set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_web_edge_redeem_ticket(text,text)') is null
		or to_regprocedure('public.qorpera_site_enter(text,text)') is null
		or to_regprocedure('public.qorpera_open_site_preview(uuid,text,text,integer)') is null
		or to_regprocedure('public.qorpera_select_surface_track_preview(uuid,uuid,uuid[],text)') is null
		or to_regprocedure('public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)') is null
		or to_regprocedure('public.qorpera_surface_preview_slot_host(text,integer)') is null
		or to_regprocedure('public.qorpera_site_preview_domain()') is null
		or to_regclass('public.qorpera_company_site_tickets') is null
		or not exists (select 1 from pg_roles where rolname = 'qorpera_web_router') then
		raise exception '20260930962000 requires 20260930834000, 20260930916000 and 20260930937000';
	end if;
	if exists (
		select 1 from information_schema.columns
		where table_schema = 'public'
			and table_name = 'qorpera_company_site_tickets'
			and column_name = 'host'
	) then
		raise exception '20260930962000 is already applied';
	end if;
end $$;

alter table public.qorpera_company_site_tickets
	add column host text check (host is null or (char_length(host) between 4 and 253 and host = lower(host) and host !~ '[^a-z0-9.-]')),
	alter column version_id drop not null,
	add constraint qorpera_company_site_tickets_next_has_version check (host is not null or version_id is not null);

create or replace function public.qorpera_web_edge_redeem_ticket(p_host text, p_ticket text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_host text := lower(btrim(coalesce(p_host, '')));
	v_host_of jsonb;
	v_scope text;
	v_site public.qorpera_company_sites%rowtype;
	v_ticket public.qorpera_company_site_tickets%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	if auth.role() is distinct from 'service_role' and session_user not in ('postgres', 'service_role', 'qorpera_web_router') then
		raise exception 'Edge ticket redeem requires service_role' using errcode = '42501';
	end if;
	if p_ticket is null or p_ticket !~ '^[A-Za-z0-9_-]{43}$' or not public.qorpera_site_hosts_on() then
		return '{"state":"refused"}'::jsonb;
	end if;
	v_host_of := public.qorpera_site_host(v_host);
	if v_host_of is null then
		v_scope := 'domain';
		select site.* into v_site
		from public.qorpera_company_site_domains as dom
		join public.qorpera_company_sites as site on site.id = dom.site_id
		join public.qorpera_site_settings as settings on settings.enabled and settings.domains_enabled
		where dom.hostname = v_host
			and dom.status in ('dns_verified', 'tls_active')
			and site.kind = 'files'
			and site.taken_down_at is null
			and not public.qorpera_company_deleting(site.profile_id);
	else
		v_scope := v_host_of ->> 'scope';
		select site.* into v_site
		from public.qorpera_company_sites as site
		where site.slug = v_host_of ->> 'slug'
			and site.kind = 'files'
			and site.taken_down_at is null
			and not public.qorpera_company_deleting(site.profile_id);
	end if;
	if v_site.id is null then
		return '{"state":"refused"}'::jsonb;
	end if;
	delete from public.qorpera_company_site_tickets as ticket
	where ticket.ticket_sha256 = public.qorpera_site_sha256(p_ticket)
		and ticket.site_id = v_site.id
		and ticket.expires_at > v_now
		and case when v_scope = 'next' then ticket.host is null else ticket.host = v_host end
	returning ticket.* into v_ticket;
	if v_ticket.ticket_sha256 is null then
		return '{"state":"refused"}'::jsonb;
	end if;
	if v_scope = 'next' then
		if not exists (
				select 1 from public.qorpera_company_site_versions as ver
				where ver.id = v_ticket.version_id and ver.site_id = v_site.id and ver.state in ('ready', 'live', 'kept')
			)
			or not exists (
				select 1 from public.qorpera_profile_members as member
				where member.profile_id = v_site.profile_id and member.user_id = v_ticket.user_id and member.role in ('owner', 'admin')
			) then
			return '{"state":"refused"}'::jsonb;
		end if;
	elsif not exists (
		select 1 from public.qorpera_profile_members as member
		where member.profile_id = v_site.profile_id and member.user_id = v_ticket.user_id
	) then
		return '{"state":"refused"}'::jsonb;
	elsif v_scope = 'preview' then
		if v_ticket.version_id is null
			or not exists (
				select 1 from public.qorpera_company_site_versions as ver
				where ver.id = v_ticket.version_id
					and ver.site_id = v_site.id
					and ver.state in ('ready', 'live', 'kept')
			)
			or not exists (
				select 1
				from public.qorpera_surface_previews as sp
				join public.qorpera_surfaces as sf on sf.id = sp.surface_id
				where sf.site_id = v_site.id
					and sp.site_version_id = v_ticket.version_id
					and sp.status = 'ready'
					and sp.expires_at > v_now
			) then
			return '{"state":"refused"}'::jsonb;
		end if;
	elsif v_ticket.version_id is not null then
		return '{"state":"refused"}'::jsonb;
	end if;
	return jsonb_build_object(
		'state', 'open',
		'site_id', v_site.id,
		'version_id', v_ticket.version_id,
		'password_version', v_site.password_version,
		'max_age', 43200
	);
end $$;

create function pg_temp.soob_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_hits integer := (length(v_def) - length(replace(v_def, p_old, ''))) / length(p_old);
begin
	if v_hits <> 1 then
		raise exception '20260930962000: anchor matched % time(s) in %', v_hits, p_target;
	end if;
	execute replace(v_def, p_old, p_new);
end $$;

select pg_temp.soob_patch('public.qorpera_site_enter(text,text)'::regprocedure,
$old$		and ticket.expires_at > v_now
	returning ticket.* into v_ticket;$old$,
$new$		and ticket.expires_at > v_now and ticket.host is null
	returning ticket.* into v_ticket;$new$);

select pg_temp.soob_patch('public.qorpera_open_site_preview(uuid,text,text,integer)'::regprocedure,
$old$		select old.ticket_sha256 from public.qorpera_company_site_tickets as old where old.site_id = v_site.id
		order by old.created_at desc offset 19);$old$,
$new$		select old.ticket_sha256 from public.qorpera_company_site_tickets as old where old.site_id = v_site.id
			and old.host is null
		order by old.created_at desc offset 19);$new$);

drop function pg_temp.soob_patch(regprocedure, text, text);

create function public.qorpera_open_surface_in_own_browser(
	p_surface_id uuid,
	p_session_id uuid default null,
	p_route text default '/'
)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
	c_schema constant text := 'qorpera.surface-own-browser/v1';
	v_surface public.qorpera_surfaces%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_site public.qorpera_company_sites%rowtype;
	v_preview public.qorpera_surface_previews%rowtype;
	v_user_id uuid;
	v_route text := coalesce(nullif(btrim(coalesce(p_route, '')), ''), '/');
	v_route_bytes bytea;
	v_path text;
	v_toggled uuid[] := '{}'::uuid[];
	v_target text := 'live';
	v_slot integer;
	v_host text;
	v_version_id uuid;
	v_ticket text;
	v_now timestamptz := clock_timestamp();
	v_expires_at timestamptz;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	if v_surface.id is null then
		raise exception 'Surface not found' using errcode = 'P0002';
	end if;
	v_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, false);
	perform public.qorpera_assert_surfaces_enabled();

	if octet_length(v_route) > 2048 or left(v_route, 1) <> '/' or left(v_route, 2) = '//'
		or strpos(v_route, E'\\') > 0 or v_route ~ '[[:cntrl:]]' then
		raise exception 'Route must be a path on the site' using errcode = '22023';
	end if;

	v_route_bytes := convert_to(v_route, 'UTF8');
	select string_agg(
		case
			when bytes.b between 48 and 57 or bytes.b between 65 and 90 or bytes.b between 97 and 122
				or bytes.b in (45, 46, 47, 95, 126) then chr(bytes.b)
			else '%' || upper(lpad(to_hex(bytes.b), 2, '0'))
		end, '' order by bytes.i)
	into v_path
	from (
		select i, get_byte(v_route_bytes, i) as b
		from generate_series(0, length(v_route_bytes) - 1) as i
	) as bytes;
	if char_length(v_path) > 4096 then
		raise exception 'Route must be a path on the site' using errcode = '22023';
	end if;

	if p_session_id is not null then
		select s.* into v_session
		from public.qorpera_surface_sessions s
		where s.id = p_session_id
			and s.surface_id = p_surface_id
			and s.profile_id = v_surface.profile_id;
		if v_session.id is null then
			raise exception 'Track session does not belong to surface' using errcode = '42501';
		end if;
		if v_surface.source_kind = 'code_repo' then
			select coalesce(array_agg(picked.id order by picked.created_at asc, picked.seq asc, picked.id asc), '{}'::uuid[])
			into v_toggled
			from (
				select ch.id, ch.created_at, ch.seq,
					row_number() over (
						partition by coalesce(ch.option_group_key, ch.id::text)
						order by ch.seq asc, ch.id asc
					) as option_rank
				from public.qorpera_surface_changes ch
				where ch.surface_id = p_surface_id
					and ch.profile_id = v_surface.profile_id
					and ch.session_id = p_session_id
					and ch.status in ('staged', 'conflicted')
			) picked
			where picked.option_rank = 1;
		end if;
	end if;
	if cardinality(v_toggled) > 0 then
		v_target := 'preview';
	end if;

	if not public.qorpera_site_hosts_on() then
		return jsonb_build_object('schema', c_schema, 'state', 'off', 'target', v_target, 'url', null);
	end if;
	if v_surface.site_id is not null then
		select site.* into v_site from public.qorpera_company_sites as site where site.id = v_surface.site_id for share;
	end if;
	if v_site.id is null or v_site.taken_down_at is not null or v_site.kind <> 'files' then
		return jsonb_build_object('schema', c_schema, 'state', 'unavailable', 'target', v_target, 'url', null);
	end if;

	if v_target = 'preview' then
		v_preview := public.qorpera_surface_upsert_preview(v_surface, v_surface.live_head_sha, v_toggled, null);
		if v_preview.status <> 'ready' or v_preview.site_version_id is null or v_preview.expires_at <= v_now then
			return jsonb_build_object(
				'schema', c_schema,
				'state', case when v_preview.status in ('failed', 'conflicted') then 'failed' else 'building' end,
				'target', v_target,
				'previewId', v_preview.id,
				'url', null
			);
		end if;
		select count(*)::integer % 8 into v_slot
		from public.qorpera_surface_sessions s
		where s.surface_id = p_surface_id
			and (s.created_at, s.id) < (v_session.created_at, v_session.id);
		v_host := public.qorpera_surface_preview_slot_host(v_site.slug, v_slot);
		v_version_id := v_preview.site_version_id;
	else
		v_host := coalesce(
			(
				select dom.hostname
				from public.qorpera_company_site_domains as dom
				join public.qorpera_site_settings as settings on settings.enabled and settings.domains_enabled
				where dom.site_id = v_site.id
					and dom.is_primary
					and dom.status in ('dns_verified', 'tls_active')
				limit 1
			),
			v_site.slug || '.' || public.qorpera_site_preview_domain()
		);
	end if;

	delete from public.qorpera_company_site_tickets as ticket where ticket.site_id = v_site.id and ticket.expires_at <= v_now;
	delete from public.qorpera_company_site_tickets as ticket where ticket.ticket_sha256 in (
		select old.ticket_sha256 from public.qorpera_company_site_tickets as old
		where old.site_id = v_site.id and old.user_id = v_user_id and old.host is not null
		order by old.created_at desc offset 19);
	v_ticket := public.qorpera_site_new_secret();
	v_expires_at := v_now + interval '2 minutes';
	insert into public.qorpera_company_site_tickets (ticket_sha256, site_id, version_id, user_id, host, created_at, expires_at)
	values (public.qorpera_site_sha256(v_ticket), v_site.id, v_version_id, v_user_id, lower(v_host), v_now, v_expires_at);

	return jsonb_build_object(
		'schema', c_schema,
		'state', 'open',
		'target', v_target,
		'previewId', v_preview.id,
		'url', 'https://' || lower(v_host) || '/.qorpera/enter?t=' || v_ticket || '&path=' || v_path,
		'expiresAt', v_expires_at
	);
end $$;

revoke all on function public.qorpera_open_surface_in_own_browser(uuid, uuid, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_open_surface_in_own_browser(uuid, uuid, text)
	to authenticated;
