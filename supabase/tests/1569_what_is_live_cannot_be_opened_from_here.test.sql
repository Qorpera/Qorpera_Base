-- @fixture 1481_a_stranger_tries_it.test.sql until "savepoint st_ready;"
create function pg_temp.la_site(p_slug text, p_public boolean, p_published timestamptz, p_company uuid default pg_temp.clp_company()) returns uuid language plpgsql as $$
declare v_site uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, source_path, current_version_id, is_public, published_at, published_by_staff_agent_id, created_by_staff_agent_id)
	values (v_site, p_company, pg_temp.cwf_environment(), p_slug, 'sites/' || p_slug, extensions.gen_random_uuid(), p_public, p_published, pg_temp.cis_agent(), pg_temp.cis_agent());
	set local session_replication_role = origin;
	return v_site;
end $$;
create function pg_temp.la_says() returns text language sql as $$
	select coalesce(string_agg(one ->> 'address' || case when (one ->> 'open')::boolean then ' open' else ' shut' end, ', '), 'none')
	from jsonb_array_elements(public.qorpera_live_addresses(pg_temp.clp_company())) as one
$$;
create function pg_temp.la_is(p_what text, p_expected text) returns void language plpgsql as $$
begin
	if pg_temp.la_says() is distinct from p_expected then raise exception 'live addresses: %: % instead of %', p_what, pg_temp.la_says(), p_expected; end if;
end $$;
insert into public.qorpera_site_settings(id, enabled, public_enabled, hosts_domain, hosts_enabled) values (true, true, true, 'qorpera.site', true)
on conflict (id) do update set enabled = true, public_enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;

do $$
declare v_shop uuid; v_old uuid; v_session uuid; v_turn jsonb; v_role text;
begin
	perform pg_temp.la_is('1: a company without a site', 'none');
	v_shop := pg_temp.la_site('la-shop', true, clock_timestamp());
	v_old := pg_temp.la_site('la-old', false, clock_timestamp() - interval '1 day');
	perform pg_temp.la_site('la-other', true, clock_timestamp(), '15690000-0000-4000-8000-000000000001');
	perform pg_temp.la_is('2: its own, the newest first, and who may open them', 'https://la-shop.qorpera.site/ open, https://la-old.qorpera.site/ shut');

	insert into public.qorpera_company_site_domains(site_id, profile_id, hostname, is_apex, status, verification_token)
	values (v_shop, pg_temp.clp_company(), 'shop.example', true, 'tls_active', repeat('a', 32)), (v_shop, pg_temp.clp_company(), 'soon.example', true, 'pending_dns', repeat('b', 32));
	perform pg_temp.la_is('3: no own domain while domains are off', 'https://la-shop.qorpera.site/ open, https://la-old.qorpera.site/ shut');
	update public.qorpera_site_settings set domains_enabled = true;
	perform pg_temp.la_is('3: an own domain that is served, and none that waits', 'https://la-shop.qorpera.site/ open, https://shop.example/ open, https://la-old.qorpera.site/ shut');
	update public.qorpera_company_site_domains set proxied = true where hostname = 'shop.example';
	perform pg_temp.la_is('4: a domain behind a proxy can be opened', 'https://la-shop.qorpera.site/ open, https://la-old.qorpera.site/ shut');
	update public.qorpera_company_site_domains set proxied = false where hostname = 'shop.example';
	update public.qorpera_site_settings set hosts_domain = 'qorpera.com';
	perform pg_temp.la_is('4: what goes another way is not in it', 'https://shop.example/ open');
	update public.qorpera_site_settings set hosts_domain = 'qorpera.site';
	set local session_replication_role = replica;
	update public.qorpera_company_sites set taken_down_at = clock_timestamp(), taken_down_reason = 'asked' where id = v_old;
	update public.qorpera_company_sites set current_version_id = null, published_at = null, published_by_staff_agent_id = null where id = v_shop;
	set local session_replication_role = origin;
	perform pg_temp.la_is('5: what is taken down or was never published is not live', 'none');

	set local session_replication_role = replica;
	update public.qorpera_company_sites set current_version_id = extensions.gen_random_uuid(), published_at = clock_timestamp(), published_by_staff_agent_id = pg_temp.cis_agent() where id = v_shop;
	set local session_replication_role = origin;
	v_session := pg_temp.cis('built')::uuid;
	perform pg_temp.cis_turn(v_session);
	v_turn := pg_temp.st_read(v_session);
	if v_turn -> 'liveAddresses' is distinct from public.qorpera_live_addresses(pg_temp.clp_company()) or jsonb_array_length(v_turn -> 'liveAddresses') <> 2
		or v_turn ->> 'sessionId' is distinct from v_session::text or not v_turn ?& array['toProve', 'conflictDetails'] then
		raise exception 'live addresses: 6: a session''s turn holds them beside everything else: %', v_turn; end if;
	v_turn := pg_temp.cis_service(format('select public.qorpera_native_surface_inspect_session(%L, %L)', pg_temp.clp_company(), v_session));
	if v_turn -> 'liveAddresses' is distinct from public.qorpera_live_addresses(pg_temp.clp_company()) or v_turn ->> 'schema' <> 'qorpera.surface-session-inspection/v1'
		or not v_turn ?& array['changes', 'updatedAt'] then raise exception 'live addresses: 6: and so does what a reviewer reads: %', v_turn; end if;
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		if has_function_privilege(v_role, 'public.qorpera_live_addresses(uuid)', 'execute') then raise exception 'live addresses: 7: % may ask for any company', v_role; end if;
	end loop;
end $$;
rollback;
