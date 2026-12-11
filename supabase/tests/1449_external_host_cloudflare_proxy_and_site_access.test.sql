-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.ehcp_assert(p_ok boolean, p_msg text)
returns void language plpgsql as $$
begin
	if not coalesce(p_ok, false) then
		raise exception 'external_host_and_cloudflare_proxy: %', p_msg;
	end if;
end $$;

create function pg_temp.ehcp_as(p_user_id uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user_id)::text, true)::text::void
$$;

do $$
declare
	v_claim jsonb := current_setting('qorpera_test.claim')::jsonb;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '14490000-0000-4000-8000-000000000002';
	v_company uuid := (v_claim ->> 'profileId')::uuid;
	v_env_id uuid;
	v_site_id uuid;
	v_surface_id uuid;
	v_studio_id uuid;
	v_role text;
	v_res jsonb;
	v_hosting jsonb;
	v_snap jsonb;
	v_job_id uuid;
	v_claimed jsonb;
	v_err text;
	v_cf_ops integer;
begin
	foreach v_role in array array['public', 'anon', 'authenticated', 'service_role', 'qorpera_secret_broker', 'qorpera_site_relay'] loop
		perform pg_temp.ehcp_assert(
			has_function_privilege(v_role, 'public.qorpera_set_surface_external_host(uuid,text,text,text)', 'EXECUTE') = (v_role = 'authenticated'),
			'qorpera_set_surface_external_host execute privilege mismatch for ' || v_role
		);
		perform pg_temp.ehcp_assert(
			has_function_privilege(v_role, 'public.qorpera_add_company_site_domain(uuid,text,boolean,boolean)', 'EXECUTE') = (v_role = 'authenticated'),
			'qorpera_add_company_site_domain execute privilege mismatch for ' || v_role
		);
		perform pg_temp.ehcp_assert(
			has_function_privilege(v_role, 'public.qorpera_set_company_site_access(uuid,text,text,text)', 'EXECUTE') = (v_role = 'authenticated'),
			'qorpera_set_company_site_access execute privilege mismatch for ' || v_role
		);
	end loop;

	select count(*) into v_cf_ops
	from public.qorpera_cloud_connector_operations
	where connector_id = 'cloudflare' and version = 1;
	perform pg_temp.ehcp_assert(v_cf_ops = 5, 'expected 5 cloudflare connector operations, got ' || v_cf_ops);

	update public.qorpera_site_settings
	set enabled = true,
		hosts_domain = 'qorpera.site',
		hosts_enabled = true,
		public_enabled = true,
		domains_enabled = true,
		edge_ipv4 = '93.164.62.162'::inet,
		edge_cname_target = 'sites.qorpera.site';
	update public.qorpera_surface_settings set enabled = true, updated_at = clock_timestamp() where singleton = true;

	select env.id into v_env_id
	from public.qorpera_company_environments as env
	where env.profile_id = v_company
	limit 1;

	insert into auth.users(id, email) values (v_viewer, 'viewer-1449@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_company, v_viewer, 'viewer-1449@example.test', 'Vera Viewer', 'viewer');

	insert into public.qorpera_code_repositories (profile_id, environment_id, owner, name, imported_from)
	values (
		v_company,
		v_env_id,
		'company',
		'qorpera-website',
		jsonb_build_object('kind', 'github', 'repository', 'Qorpera/Qorpera_Website')
	);

	insert into public.qorpera_company_sites (profile_id, environment_id, slug, title, source_path, code_owner, code_name)
	values (v_company, v_env_id, 'qorpera-site-test', 'Qorpera Site', 'code/company/qorpera-website', 'company', 'qorpera-website')
	returning id into v_site_id;
	insert into public.qorpera_company_site_secrets (site_id, password) values (v_site_id, 'test-pass-1449');

	perform pg_temp.ehcp_as(v_owner);
	set local role authenticated;

	begin
		perform public.qorpera_add_company_site_domain(v_site_id, 'qorpera.com', true, true);
		perform pg_temp.ehcp_assert(false, 'qorpera.com must be rejected');
	exception when others then
		v_err := sqlerrm;
		perform pg_temp.ehcp_assert(v_err = 'DOMAIN_INVALID', 'expected DOMAIN_INVALID for qorpera.com, got ' || v_err);
	end;

	v_res := public.qorpera_add_company_site_domain(v_site_id, 'fjordfield.dk', true, true);
	perform pg_temp.ehcp_assert(v_res ->> 'hostname' = 'fjordfield.dk', 'proxied domain accepted');
	perform pg_temp.ehcp_assert((v_res ->> 'proxied')::boolean = true, 'proxied flag returned');
	perform pg_temp.ehcp_assert(v_res -> 'dns' ->> 'txtHost' = '_qorpera.fjordfield.dk', 'txt host returned');

	v_res := public.qorpera_add_company_site_domain(v_site_id, 'www.fjordfield.dk', false);
	perform pg_temp.ehcp_assert((v_res ->> 'proxied')::boolean = false, 'proxied defaults to false');

	begin
		perform public.qorpera_add_company_site_domain(v_site_id, 'bad.qorpera.site', false, false);
		perform pg_temp.ehcp_assert(false, 'qorpera.site subdomain must be rejected');
	exception when others then
		v_err := sqlerrm;
		perform pg_temp.ehcp_assert(v_err = 'DOMAIN_INVALID', 'expected DOMAIN_INVALID for *.qorpera.site, got ' || v_err);
	end;

	v_hosting := public.qorpera_company_site_hosting(v_company);
	perform pg_temp.ehcp_assert(
		exists (
			select 1
			from jsonb_array_elements(v_hosting -> 'sites' -> 0 -> 'domains') as d
			where d ->> 'hostname' = 'fjordfield.dk' and (d ->> 'proxied')::boolean = true
		),
		'hosting domain row includes proxied=true'
	);
	perform pg_temp.ehcp_assert(
		(v_hosting -> 'sites' -> 0) ? 'offlineMessage' and v_hosting -> 'sites' -> 0 -> 'offlineMessage' = 'null'::jsonb,
		'hosting site row includes a null offlineMessage'
	);

	v_res := public.qorpera_set_company_site_access(v_site_id, 'offline', null, '  Back soon.  ');
	perform pg_temp.ehcp_assert(v_res ->> 'access' = 'offline', 'offline access returned');
	perform pg_temp.ehcp_assert(v_res ->> 'offlineMessage' = 'Back soon.', 'offline message trimmed');
	perform pg_temp.ehcp_assert((v_res ->> 'isPublic')::boolean = false, 'offline site is not public');

	begin
		perform public.qorpera_set_company_site_access(v_site_id, 'offline', null, '   ');
		perform pg_temp.ehcp_assert(false, 'blank offline message must be rejected');
	exception when others then
		v_err := sqlerrm;
		perform pg_temp.ehcp_assert(v_err = 'SITE_OFFLINE_MESSAGE_INVALID', 'expected SITE_OFFLINE_MESSAGE_INVALID, got ' || v_err);
	end;

	v_res := public.qorpera_set_company_site_access(v_site_id, 'password', 'trail-walk-2026', null);
	perform pg_temp.ehcp_assert(v_res ->> 'access' = 'password', 'password access returned');
	perform pg_temp.ehcp_assert(v_res -> 'offlineMessage' = 'null'::jsonb, 'password clears the offline message');
	perform pg_temp.ehcp_assert(
		(public.qorpera_company_site_password(v_site_id) ->> 'password') = 'trail-walk-2026',
		'password access sets the visitor password'
	);

	begin
		perform public.qorpera_set_company_site_access(v_site_id, 'password', 'short', null);
		perform pg_temp.ehcp_assert(false, 'short password must be rejected');
	exception when others then
		perform pg_temp.ehcp_assert(sqlstate = '22023', 'expected 22023 for a short password');
	end;

	v_res := public.qorpera_set_company_site_access(v_site_id, 'live');
	perform pg_temp.ehcp_assert((v_res ->> 'isPublic')::boolean = true, 'live access makes the site public');

	v_res := public.qorpera_set_company_site_access(v_site_id, 'offline', null, 'Closed for the winter.');

	perform pg_temp.ehcp_as(v_viewer);
	begin
		perform public.qorpera_set_company_site_access(v_site_id, 'live');
		perform pg_temp.ehcp_assert(false, 'viewer must not change site access');
	exception when others then
		perform pg_temp.ehcp_assert(sqlstate = '42501', 'expected 42501 for viewer access change');
	end;

	reset role;

	set local role service_role;
	v_snap := public.qorpera_web_edge_snapshot();
	reset role;
	perform pg_temp.ehcp_assert(
		exists (
			select 1
			from jsonb_array_elements(v_snap -> 'custom_domains') as d
			where d ->> 'hostname' = 'fjordfield.dk' and (d ->> 'proxied')::boolean = true
		),
		'web edge snapshot surfaces proxied=true for fjordfield.dk'
	);
	perform pg_temp.ehcp_assert(
		exists (
			select 1
			from jsonb_array_elements(v_snap -> 'sites') as s
			where s ->> 'id' = v_site_id::text and s ->> 'offline_message' = 'Closed for the winter.'
		),
		'web edge snapshot carries the offline message'
	);

	perform pg_temp.ehcp_as(v_owner);
	set local role authenticated;
	v_surface_id := (public.qorpera_create_surface(
		v_company, 'Website', 'website', 'live_build', 'website', 'globe', '#111111', null, null, false
	) ->> 'id')::uuid;
	v_studio_id := (public.qorpera_create_surface(
		v_company, 'Notes', 'notes', 'studio', 'strategy', 'sparkle', '#111111', null, null, false
	) ->> 'id')::uuid;

	v_res := public.qorpera_set_surface_external_host(v_surface_id, 'https://Fjordfield.dk/', 'cloudflare', 'github_pr');
	perform pg_temp.ehcp_assert(v_res ->> 'externalHostUrl' = 'https://fjordfield.dk', 'normalized externalHostUrl');
	perform pg_temp.ehcp_assert(v_res ->> 'externalHostProvider' = 'cloudflare', 'externalHostProvider stored');
	perform pg_temp.ehcp_assert(v_res ->> 'publishTarget' = 'github_pr', 'publishTarget stored');

	begin
		perform public.qorpera_set_surface_external_host(v_surface_id, 'http://fjordfield.dk', 'cloudflare', 'github_pr');
		perform pg_temp.ehcp_assert(false, 'non-https external host must be rejected');
	exception when others then
		v_err := sqlerrm;
		perform pg_temp.ehcp_assert(v_err = 'EXTERNAL_HOST_URL_INVALID', 'expected EXTERNAL_HOST_URL_INVALID, got ' || v_err);
	end;

	begin
		perform public.qorpera_set_surface_external_host(v_studio_id, 'https://fjordfield.dk', 'cloudflare', 'github_pr');
		perform pg_temp.ehcp_assert(false, 'studio surface must reject external host');
	exception when others then
		perform pg_temp.ehcp_assert(sqlstate = '22023', 'expected 22023 for non-code surface');
	end;

	perform pg_temp.ehcp_as(v_viewer);
	begin
		perform public.qorpera_set_surface_external_host(v_surface_id, 'https://fjordfield.dk', 'cloudflare', 'github_push');
		perform pg_temp.ehcp_assert(false, 'viewer must not set external host');
	exception when others then
		perform pg_temp.ehcp_assert(sqlstate = '42501', 'expected 42501 for viewer');
	end;

	reset role;

	update public.qorpera_surfaces
	set repository_key = 'company/qorpera-website'
	where id = v_surface_id;

	insert into public.qorpera_surface_jobs (profile_id, surface_id, kind, status, payload)
	values (v_company, v_surface_id, 'publish_surface', 'queued', jsonb_build_object('pinnedHeadSha', repeat('a', 40)))
	returning id into v_job_id;

	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(10, 'code_repo');
	reset role;
	perform pg_temp.ehcp_assert(
		exists (
			select 1
			from jsonb_array_elements(v_claimed -> 'publishes') as j
			where (j ->> 'jobId')::uuid = v_job_id
				and j ->> 'surfaceSlug' = 'website'
				and j ->> 'surfaceTitle' = 'Website'
				and j ->> 'publishTarget' = 'github_pr'
				and j ->> 'externalHostUrl' = 'https://fjordfield.dk'
				and j ->> 'githubRepository' = 'Qorpera/Qorpera_Website'
		),
		'claimed publish job must include surfaceSlug, surfaceTitle, publishTarget, externalHostUrl, and githubRepository'
	);
end $$;
