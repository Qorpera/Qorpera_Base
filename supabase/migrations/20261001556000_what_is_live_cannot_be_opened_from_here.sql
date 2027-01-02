set local lock_timeout = '3s';

create function public.qorpera_live_addresses(p_profile_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('address', live.address, 'open', live.open) order by live.published_at desc nulls last, live.address), '[]')
	from (
		select served.address, public.qorpera_site_row_seen(site) as open, site.published_at
		from public.qorpera_company_sites as site cross join public.qorpera_site_settings as settings cross join lateral (
			select 'https://' || site.slug || '.' || settings.hosts_domain || '/' as address where settings.hosts_enabled and settings.hosts_domain = 'qorpera.site'
			union all
			select 'https://' || domain.hostname || '/' from public.qorpera_company_site_domains as domain
			where domain.site_id = site.id and domain.status = 'tls_active' and not domain.proxied and settings.domains_enabled
		) as served
		where site.profile_id = p_profile_id and site.kind = 'files' and site.taken_down_at is null and settings.enabled
			and (site.current_version_id is not null or site.live_deployment_id is not null)
		order by site.published_at desc nulls last, served.address limit 20
	) as live
$$;
comment on function public.qorpera_live_addresses(uuid) is
	'20261001556000: the addresses at which the platform''s own servers show what this company has live, the newest 20, and whether anyone may open them (open) or only who has the password. Machines of agents cannot reach those servers, so this is how a session knows what a link leads to. It says what is published, not that somebody has just opened it. Addresses under qorpera.com and domains behind a proxy go another way, can be opened, and are not in it.';
revoke all on function public.qorpera_live_addresses(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_patch record;
	v_text text;
	v_adds constant text := E'\treturn jsonb_build_object(''liveAddresses'', public.qorpera_live_addresses(v_session.profile_id)) || jsonb_build_object(\n';
begin
	for v_patch in select * from (values
		('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure, E'\treturn jsonb_build_object(\n\t\t''sessionId'', v_session.id,\n'),
		('public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure, E'\treturn jsonb_build_object(\n\t\t''schema'', ''qorpera.surface-session-inspection/v1'',\n')
	) as known(func, old) loop
		v_text := pg_catalog.pg_get_functiondef(v_patch.func);
		if (char_length(v_text) - char_length(replace(v_text, v_patch.old, ''))) / char_length(v_patch.old) <> 1 then
			raise exception '20261001556000 does not know % any more', v_patch.func; end if;
		execute replace(v_text, v_patch.old, v_adds || substr(v_patch.old, strpos(v_patch.old, E'\n') + 1));
	end loop;
end $$;
