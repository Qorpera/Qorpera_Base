-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.soob_assert(p_condition boolean, p_message text)
returns void language plpgsql as $$
begin
	if not coalesce(p_condition, false) then
		raise exception 'surface_open_in_own_browser: %', p_message;
	end if;
end $$;

create function pg_temp.soob_as(p_user uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, true)::text::void
$$;

create function pg_temp.soob_open(p_user uuid, p_surface uuid, p_session uuid, p_route text)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform pg_temp.soob_as(p_user);
	set local role authenticated;
	v_result := public.qorpera_open_surface_in_own_browser(p_surface, p_session, p_route);
	reset role;
	return v_result;
end $$;

create function pg_temp.soob_open_error(p_user uuid, p_surface uuid, p_session uuid, p_route text)
returns text language plpgsql as $$
declare v_state text;
begin
	perform pg_temp.soob_open(p_user, p_surface, p_session, p_route);
	return 'none';
exception when others then
	get stacked diagnostics v_state = returned_sqlstate;
	reset role;
	return v_state;
end $$;

create function pg_temp.soob_redeem(p_host text, p_ticket text)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_result := public.qorpera_web_edge_redeem_ticket(p_host, p_ticket);
	reset role;
	return v_result;
end $$;

create function pg_temp.soob_site_enter(p_host text, p_ticket text)
returns jsonb language plpgsql as $$
declare v_result jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_result := public.qorpera_site_enter(p_host, p_ticket);
	reset role;
	return v_result;
end $$;

create function pg_temp.soob_ticket(p_url text)
returns text language sql immutable as $$
	select substring(p_url from '\?t=([A-Za-z0-9_-]{43})&')
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '14470000-0000-4000-8000-000000000003';
	v_outsider constant uuid := '14470000-0000-4000-8000-000000000004';
	v_surface uuid;
	v_other_surface uuid;
	v_site public.qorpera_company_sites%rowtype;
	v_s1 uuid;
	v_s2 uuid;
	v_foreign_session uuid;
	v_c1 uuid;
	v_version uuid;
	v_open jsonb;
	v_ticket text;
	v_next_ticket text;
	v_owner_ticket text;
	v_redeem jsonb;
	v_row public.qorpera_company_site_tickets%rowtype;
	v_state text;
begin
	perform pg_temp.soob_assert(
		has_function_privilege('authenticated', 'public.qorpera_open_surface_in_own_browser(uuid,uuid,text)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_open_surface_in_own_browser(uuid,uuid,text)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_open_surface_in_own_browser(uuid,uuid,text)', 'EXECUTE')
		and has_function_privilege('qorpera_web_router', 'public.qorpera_web_edge_redeem_ticket(text,text)', 'EXECUTE')
		and has_function_privilege('service_role', 'public.qorpera_web_edge_redeem_ticket(text,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_web_edge_redeem_ticket(text,text)', 'EXECUTE'),
		'grants: members mint, only the router and service redeem'
	);

	update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	insert into auth.users(id, email) values
		(v_viewer, 'viewer-1447@example.test'),
		(v_outsider, 'outsider-1447@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company, v_viewer, 'viewer-1447@example.test', 'Viewer', 'viewer');

	perform pg_temp.soob_as(v_owner);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		v_company, 'Storefront', 'storefront', 'live_build', 'website', 'globe', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_other_surface := (public.qorpera_create_surface(
		v_company, 'Back office', 'back-office', 'live_build', 'website', 'globe', '#0a84ff', null, null, false
	) ->> 'id')::uuid;
	v_s1 := (public.qorpera_start_surface_session(v_surface, 'Variant A', 'Variant A') ->> 'id')::uuid;
	v_s2 := (public.qorpera_start_surface_session(v_surface, 'Variant B', 'Variant B') ->> 'id')::uuid;
	v_foreign_session := (public.qorpera_start_surface_session(v_other_surface, 'Other', 'Other') ->> 'id')::uuid;
	reset role;

	select site.* into strict v_site
	from public.qorpera_surfaces sf join public.qorpera_company_sites site on site.id = sf.site_id
	where sf.id = v_surface;
	update public.qorpera_surfaces set live_head_sha = repeat('1', 40) where id = v_surface;
	update public.qorpera_surface_sessions set created_at = clock_timestamp() - interval '1 minute' where id = v_s1;

	v_c1 := (public.qorpera_record_surface_change(v_s2, 'Hero B', 'Hero B', 'git_range',
		repeat('1', 40), repeat('3', 40), '{}'::uuid[], array['src/hero.tsx'], null, null, false) ->> 'changeId')::uuid;

	perform pg_temp.soob_assert(
		pg_temp.soob_open_error(v_outsider, v_surface, v_s2, '/') = '42501',
		'a non-member is refused'
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_open_error(v_viewer, v_surface, v_foreign_session, '/') = '42501',
		'a session of another surface is refused'
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_open_error(v_viewer, v_surface, v_s2, '//evil.example') = '22023'
		and pg_temp.soob_open_error(v_viewer, v_surface, v_s2, 'shop') = '22023'
		and pg_temp.soob_open_error(v_viewer, v_surface, v_s2, '/a' || chr(10) || 'b') = '22023',
		'a route that is no path on the site is refused'
	);

	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s2, '/shop');
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'building'
		and v_open ->> 'target' = 'preview'
		and v_open ->> 'previewId' is not null
		and v_open -> 'url' = 'null'::jsonb
		and not exists (select 1 from public.qorpera_company_site_tickets where site_id = v_site.id),
		'a preview not built yet gives no link and no ticket: ' || v_open::text
	);

	insert into public.qorpera_company_site_versions(
		site_id, first_publish, title, source_path, manifest_sha256, file_count, total_bytes, state, tree, change, main_sha
	) values (
		v_site.id, true, 'Preview B', 'dist', repeat('4', 64), 1, 11, 'ready', repeat('a', 40), 1, repeat('b', 40)
	) returning id into v_version;
	update public.qorpera_surface_previews
	set status = 'ready', site_version_id = v_version
	where id = (v_open ->> 'previewId')::uuid;

	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s2, '/shop?id=3 ü');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'open'
		and v_open ->> 'target' = 'preview'
		and v_ticket is not null
		and v_open ->> 'url' = 'https://' || v_site.slug || '--p1.qorpera.site/.qorpera/enter?t=' || v_ticket
			|| '&path=/shop%3Fid%3D3%20%C3%BC',
		'a ready track preview opens on the session''s own slot with the route encoded: ' || v_open::text
	);
	select * into strict v_row from public.qorpera_company_site_tickets where ticket_sha256 = public.qorpera_site_sha256(v_ticket);
	perform pg_temp.soob_assert(
		v_row.host = v_site.slug || '--p1.qorpera.site'
		and v_row.version_id = v_version
		and v_row.user_id = v_viewer
		and v_row.expires_at <= clock_timestamp() + interval '2 minutes',
		'the ticket is kept by its digest, bound to host, version and member, for 2 minutes'
	);

	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p0.qorpera.site', v_ticket) ->> 'state' = 'refused'
		and pg_temp.soob_redeem(v_site.slug || '--next.qorpera.site', v_ticket) ->> 'state' = 'refused'
		and pg_temp.soob_redeem(v_site.slug || '.qorpera.site', v_ticket) ->> 'state' = 'refused',
		'a preview ticket opens no other host'
	);
	v_redeem := pg_temp.soob_redeem(v_site.slug || '--p1.qorpera.site', v_ticket);
	perform pg_temp.soob_assert(
		v_redeem ->> 'state' = 'open'
		and (v_redeem ->> 'site_id')::uuid = v_site.id
		and (v_redeem ->> 'version_id')::uuid = v_version
		and (v_redeem ->> 'max_age')::integer = 43200,
		'the preview ticket opens its slot with its version: ' || v_redeem::text
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p1.qorpera.site', v_ticket) ->> 'state' = 'refused',
		'a ticket opens once'
	);

	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s2, '/');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	update public.qorpera_surface_previews set status = 'failed' where id = (v_open ->> 'previewId')::uuid;
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p1.qorpera.site', v_ticket) ->> 'state' = 'refused',
		'a ticket for a preview that is no longer ready is refused'
	);
	update public.qorpera_surface_previews set status = 'ready' where id = (v_open ->> 'previewId')::uuid;

	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s2, '/');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	update public.qorpera_company_site_tickets set user_id = v_outsider
	where ticket_sha256 = public.qorpera_site_sha256(v_ticket);
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p1.qorpera.site', v_ticket) ->> 'state' = 'refused',
		'a ticket of someone who is no member is refused'
	);

	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s1, '/');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'open'
		and v_open ->> 'target' = 'live'
		and v_open ->> 'url' = 'https://' || v_site.slug || '.qorpera.site/.qorpera/enter?t=' || v_ticket || '&path=/',
		'a session with no waiting change opens the live site: ' || v_open::text
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p0.qorpera.site', v_ticket) ->> 'state' = 'refused',
		'a live ticket opens no preview slot'
	);
	v_redeem := pg_temp.soob_redeem(v_site.slug || '.qorpera.site', v_ticket);
	perform pg_temp.soob_assert(
		v_redeem ->> 'state' = 'open'
		and (v_redeem ->> 'site_id')::uuid = v_site.id
		and v_redeem -> 'version_id' = 'null'::jsonb,
		'a live ticket opens the site''s own host without a version: ' || v_redeem::text
	);

	update public.qorpera_site_settings set domains_enabled = true;
	insert into public.qorpera_company_site_domains(site_id, profile_id, hostname, is_apex, is_primary, status, verification_token)
	values (v_site.id, v_company, 'shop-1447.example.test', true, true, 'tls_active', repeat('a', 32));
	v_open := pg_temp.soob_open(v_owner, v_surface, null, '/about');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'open'
		and v_open ->> 'target' = 'live'
		and v_open ->> 'url' = 'https://shop-1447.example.test/.qorpera/enter?t=' || v_ticket || '&path=/about',
		'the live site opens on its primary domain: ' || v_open::text
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '.qorpera.site', v_ticket) ->> 'state' = 'refused'
		and pg_temp.soob_redeem('shop-1447.example.test', v_ticket) ->> 'state' = 'open',
		'a domain ticket opens the domain only'
	);

	v_open := pg_temp.soob_open(v_owner, v_surface, v_s2, '/');
	v_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	perform pg_temp.soob_assert(
		pg_temp.soob_site_enter(v_site.slug || '--next.qorpera.site', v_ticket) ->> 'state' = 'refused'
		and exists (select 1 from public.qorpera_company_site_tickets where ticket_sha256 = public.qorpera_site_sha256(v_ticket)),
		'site-serve''s next door neither opens nor spends an owner''s preview ticket'
	);
	perform pg_temp.soob_assert(
		pg_temp.soob_redeem(v_site.slug || '--p1.qorpera.site', v_ticket) ->> 'state' = 'open',
		'the owner''s preview ticket still opens its slot'
	);
	v_next_ticket := public.qorpera_site_new_secret();
	insert into public.qorpera_company_site_tickets(ticket_sha256, site_id, version_id, user_id, created_at, expires_at)
	values (public.qorpera_site_sha256(v_next_ticket), v_site.id, v_version, v_owner,
		clock_timestamp() - interval '10 seconds', clock_timestamp() + interval '2 minutes');
	perform pg_temp.soob_assert(
		pg_temp.soob_site_enter(v_site.slug || '--next.qorpera.site', v_next_ticket) ->> 'state' = 'open',
		'site-serve''s next door still opens a Look first ticket'
	);
	perform pg_temp.soob_assert(
		strpos(pg_get_functiondef('public.qorpera_open_site_preview(uuid,text,text,integer)'::regprocedure),
			'and old.host is null') > 0,
		'Look first keeps its newest 20 apart from the members'' tickets'
	);

	v_next_ticket := public.qorpera_site_new_secret();
	insert into public.qorpera_company_site_tickets(ticket_sha256, site_id, version_id, user_id, created_at, expires_at)
	values (public.qorpera_site_sha256(v_next_ticket), v_site.id, v_version, v_owner,
		clock_timestamp() - interval '10 seconds', clock_timestamp() + interval '2 minutes');
	v_open := pg_temp.soob_open(v_owner, v_surface, null, '/');
	v_owner_ticket := pg_temp.soob_ticket(v_open ->> 'url');
	for i in 1..21 loop
		perform pg_temp.soob_open(v_viewer, v_surface, null, '/');
	end loop;
	perform pg_temp.soob_assert(
		(select count(*) from public.qorpera_company_site_tickets
			where site_id = v_site.id and user_id = v_viewer and host is not null) = 20
		and exists (select 1 from public.qorpera_company_site_tickets where ticket_sha256 = public.qorpera_site_sha256(v_next_ticket))
		and exists (select 1 from public.qorpera_company_site_tickets where ticket_sha256 = public.qorpera_site_sha256(v_owner_ticket)),
		'a member keeps their newest 20 tickets and evicts nobody else''s'
	);

	perform pg_temp.soob_assert(
		pg_temp.soob_open(v_viewer, v_surface, null, '/' || repeat('a', 2047)) ->> 'state' = 'open'
		and pg_temp.soob_open_error(v_viewer, v_surface, null, '/' || repeat('a', 2048)) = '22023',
		'a route is at most 2048 bytes, as the router counts it'
	);
	v_open := pg_temp.soob_open(v_viewer, v_surface, null, '/' || repeat('ü', 682));
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'open'
		and char_length(substring(v_open ->> 'url' from '&path=(.*)$')) = 4093
		and pg_temp.soob_open_error(v_viewer, v_surface, null, '/' || repeat('ü', 683)) = '22023',
		'a route whose redirect would not fit the router''s 4096-character Location is refused before any ticket'
	);

	begin
		insert into public.qorpera_company_site_tickets(ticket_sha256, site_id, version_id, user_id, expires_at)
		values (repeat('5', 64), v_site.id, null, v_owner, clock_timestamp() + interval '2 minutes');
		v_state := 'none';
	exception when check_violation then
		v_state := '23514';
	end;
	perform pg_temp.soob_assert(v_state = '23514', 'a next-host ticket keeps its version');

	update public.qorpera_site_settings set hosts_enabled = false;
	v_open := pg_temp.soob_open(v_viewer, v_surface, v_s2, '/');
	perform pg_temp.soob_assert(
		v_open ->> 'state' = 'off' and v_open -> 'url' = 'null'::jsonb,
		'own hosts off gives no link: ' || v_open::text
	);
end $$;
