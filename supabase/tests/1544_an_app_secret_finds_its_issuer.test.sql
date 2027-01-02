-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.si_holds(p_holds boolean, p_what text) returns void language plpgsql as $$
begin
	if p_holds is not true then raise exception '1544: %', p_what; end if;
end $$;
create function pg_temp.si_person(p_n integer) returns uuid language sql immutable as $$
	select (case when p_n = 2 then 'f5440000' else '15440000' end || '-0000-4000-8000-00000000000' || p_n)::uuid
$$;
create function pg_temp.si_issuers(p_secret_name text) returns uuid[] language sql as $$
	select array_agg(distinct app_grant.issued_by_user_id) from public.qorpera_app_secret_grants as app_grant
	join public.qorpera_cloud_secrets as secret on secret.id = app_grant.secret_id
	where secret.secret_name = p_secret_name and app_grant.status = 'active' and app_grant.issued_by_agent
$$;

do $$
declare
	v_company constant uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_founder constant uuid := '85600000-0000-4000-8000-000000000001';
	v_first_admin constant uuid := pg_temp.si_person(1); v_first_owner constant uuid := pg_temp.si_person(2);
	v_contributor constant uuid := pg_temp.si_person(3); v_left constant uuid := pg_temp.si_person(4);
	v_broker constant uuid := pg_temp.si_person(5); v_lease constant uuid := pg_temp.si_person(6);
	v_environment uuid; v_surface uuid; v_session uuid; v jsonb;
begin
	update public.qorpera_site_settings
	set enabled = true, public_enabled = true, domains_enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
	update public.qorpera_surface_settings set enabled = true where singleton;
	select environment_id into strict v_environment from public.qorpera_company_cofounders where profile_id = v_company;

	insert into auth.users(id, email) select pg_temp.si_person(n), 'person-' || n || '@example.test' from generate_series(1, 4) as n;
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role, joined_at) values
		(v_company, v_first_admin, 'person-1@example.test', 'First admin', 'admin', clock_timestamp() - interval '30 days'),
		(v_company, v_first_owner, 'person-2@example.test', 'First owner', 'owner', clock_timestamp() - interval '20 days'),
		(v_company, v_contributor, 'person-3@example.test', 'Contributor', 'contributor', clock_timestamp() - interval '40 days');
	update public.qorpera_profile_members set joined_at = clock_timestamp() - interval '10 days' where profile_id = v_company and user_id = v_founder;

	insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256)
	values (v_broker, v_company, 'https://broker.example.test', 'company-kek-1544', repeat('a', 64));
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind, connector_id, secret_name, purpose, status,
		current_version, created_by_user_id)
	select extensions.gen_random_uuid(), v_company, v_environment, v_broker, 'company', 'environment', stored.name, 'A key', 'active', 1, stored.by
	from (values ('by_contributor', v_contributor), ('by_contributor_too', v_contributor), ('by_one_who_left', v_left), ('by_admin', v_first_admin),
		('by_founder', v_founder)) as stored(name, by);

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_founder)::text, true);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(v_company, 'App', 'app-1544', 'live_build', 'web_app', 'monitor', '#0a84ff', null, null, false) ->> 'id')::uuid;
	reset role;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, title, prompt, state, lease_token, lease_expires_at)
	values (v_company, v_surface, 'Wire it', 'Wire it', 'running', v_lease, clock_timestamp() + interval '5 minutes') returning id into v_session;

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v := public.qorpera_native_surface_configure_runtime(v_company, v_surface, null, null, null, 'configure', array['BY_CONTRIBUTOR', 'BY_ONE_WHO_LEFT', 'BY_ADMIN', 'BY_FOUNDER']);
	perform pg_temp.si_holds(jsonb_array_length(v -> 'grants') = 8 and v -> 'grantedSecrets' = '["BY_ADMIN", "BY_CONTRIBUTOR", "BY_FOUNDER", "BY_ONE_WHO_LEFT"]',
		'the Co-Founder grants each of them, for trying and live: ' || v::text);
	v := public.qorpera_native_surface_configure_runtime(v_company, null, null, v_session, v_lease, 'configure', array['BY_CONTRIBUTOR_TOO']);
	perform pg_temp.si_holds(v -> 'grantedSecrets' = '["BY_CONTRIBUTOR_TOO"]', 'and a coding session: ' || v::text);
	reset role;

	perform pg_temp.si_holds(pg_temp.si_issuers('by_contributor') = array[v_first_owner] and pg_temp.si_issuers('by_contributor_too') = array[v_first_owner]
		and pg_temp.si_issuers('by_one_who_left') = array[v_first_owner],
		'the owner who has been there longest stands for who may not grant, before an admin who came earlier');
	perform pg_temp.si_holds(pg_temp.si_issuers('by_admin') = array[v_first_admin] and pg_temp.si_issuers('by_founder') = array[v_founder],
		'an owner or admin stands for what they stored themselves');
end $$;

rollback;
