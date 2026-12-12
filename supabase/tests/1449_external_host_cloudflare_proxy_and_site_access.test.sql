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
	v_set uuid;
	v_first uuid;
	v_second uuid;
	v_choice uuid;
	v_alternative uuid;
	v_surface_id uuid;
	v_studio_id uuid;
	v_role text;
	v_res jsonb;
	v_hosting jsonb;
	v_review jsonb;
	v_revision jsonb;
	v_stale uuid;
	v_option uuid;
	v_cf_secret uuid := extensions.gen_random_uuid();
	v_snap jsonb;
	v_job_id uuid;
	v_claimed jsonb;
	v_err text;
	v_cf_ops integer;
	v_broker uuid := extensions.gen_random_uuid();
	v_secret uuid := extensions.gen_random_uuid();
	v_envelope bytea := decode(repeat('ab', 64), 'hex');
	v_token uuid;
	v_repo jsonb := jsonb_build_object('host', 'github.com', 'owner', 'Qorpera', 'name', 'Qorpera_Website', 'baseBranch', 'main');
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
		perform pg_temp.ehcp_assert(
			has_function_privilege(v_role, 'public.qorpera_publish_reviewed_surface(uuid,jsonb)', 'EXECUTE') = (v_role = 'authenticated')
			and has_function_privilege(v_role, 'public.qorpera_review_surface_session(uuid,text,uuid,jsonb)', 'EXECUTE') = (v_role = 'authenticated')
			and not has_function_privilege(v_role, 'public.qorpera_surface_publish_snapshot(public.qorpera_surfaces)', 'EXECUTE'),
			'review execute privilege mismatch for ' || v_role
		);
	end loop;

	perform pg_temp.ehcp_assert(
		not has_function_privilege('authenticated', 'public.qorpera_surface_external_host_url_valid(text)', 'EXECUTE'),
		'URL validation helper must stay internal'
	);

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

	perform public.qorpera_set_company_site_public(v_site_id, true);
	v_hosting := public.qorpera_company_site_hosting(v_company);
	perform pg_temp.ehcp_assert(v_hosting #> '{sites,0,offlineMessage}' = 'null'::jsonb,
		'visibility changes in the address sheet clear the offline page');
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

	begin
		perform public.qorpera_set_surface_external_host(v_surface_id, null, null, 'github_push');
		raise exception 'GitHub publishing without a connected host must be rejected';
	exception when sqlstate '22023' then null;
	end;
	perform public.qorpera_bind_surface_repository(v_surface_id, 'company/qorpera-website', null, 'main');
	perform public.qorpera_set_surface_auto_publish(v_surface_id, true);
	v_res := public.qorpera_set_surface_external_host(v_surface_id, 'https://Fjordfield.dk/', 'cloudflare', 'github_pr');
	perform pg_temp.ehcp_assert(v_res ->> 'externalHostUrl' = 'https://fjordfield.dk', 'normalized externalHostUrl');
	perform pg_temp.ehcp_assert(v_res ->> 'externalHostProvider' = 'cloudflare', 'externalHostProvider stored');
	perform pg_temp.ehcp_assert(v_res ->> 'publishTarget' = 'github_pr', 'publishTarget stored');
	perform pg_temp.ehcp_assert(v_res ->> 'autoPublish' = 'false', 'GitHub publishing must be explicit');
	begin
		perform public.qorpera_set_surface_auto_publish(v_surface_id, true);
		raise exception 'GitHub target must reject auto-publishing on approval';
	exception when check_violation then null;
	end;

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

	update public.qorpera_surfaces set live_head_sha = repeat('a', 40) where id = v_surface_id;
	v_review := jsonb_build_object(
		'liveHeadSha', repeat('a', 40), 'repositoryKey', 'company/qorpera-website', 'repositorySubpath', null,
		'defaultBranch', 'main', 'publishTarget', 'github_pr', 'externalHostUrl', 'https://fjordfield.dk'
	);
	perform pg_temp.ehcp_as(v_viewer);
	set local role authenticated;
	begin
		perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review);
		raise exception 'Viewers must not queue a reviewed publish';
	exception when insufficient_privilege then null;
	end;
	perform pg_temp.ehcp_as(v_owner);
	begin
		perform public.qorpera_publish_surface(v_surface_id);
		raise exception 'GitHub publishing must not use a legacy request without review';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review || '{"publishTarget":"github_push"}');
		raise exception 'A changed destination must invalidate confirmation';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review || jsonb_build_object('liveHeadSha', repeat('f', 40)));
		raise exception 'A changed commit must invalidate confirmation';
	exception when sqlstate '55000' then null;
	end;
	perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review);
	reset role;
	select id into strict v_stale from public.qorpera_surface_jobs
	where surface_id = v_surface_id and kind = 'publish_surface';
	update public.qorpera_surfaces set live_head_sha = repeat('d', 40) where id = v_surface_id;
	set local role service_role;
	v_claimed := public.qorpera_surface_claim_pending_jobs_for_lane(10, 'code_repo');
	reset role;
	perform pg_temp.ehcp_assert(
		not exists (select 1 from jsonb_array_elements(v_claimed -> 'publishes') p where p ->> 'jobId' = v_stale::text)
		and (select status = 'failed' and lease_token is null from public.qorpera_surface_jobs where id = v_stale)
		and (select publish_status = 'failed' from public.qorpera_surfaces where id = v_surface_id),
		'A concurrent merge before claim must stop the job without a worker lease'
	);
	update public.qorpera_surfaces set live_head_sha = repeat('a', 40) where id = v_surface_id;
	set local role authenticated;
	perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review);
	begin
		perform public.qorpera_publish_reviewed_surface(v_surface_id, v_review);
		raise exception 'A second publish cannot overwrite a reviewed job';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform public.qorpera_set_surface_external_host(v_surface_id, 'https://fjordfield.dk', 'cloudflare', 'github_push');
		raise exception 'A queued PR must not turn into a push';
	exception when sqlstate '55000' then null;
	end;
	reset role;
	select id into strict v_job_id from public.qorpera_surface_jobs
	where surface_id = v_surface_id and kind = 'publish_surface' and status = 'queued';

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
				and j #> '{payload,review}' = v_review
				and j ->> 'liveHeadSha' = repeat('a', 40)
		),
		'claimed publish job must include surfaceSlug, surfaceTitle, publishTarget, externalHostUrl, and githubRepository'
	);

	v_token := (v_claimed #>> '{publishes,0,leaseToken}')::uuid;
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform public.qorpera_configure_coding_executor(v_env_id, 'exec-1449', true);
	insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256)
	values (v_broker, v_company, 'https://secrets.qorpera.test', 'company-kek-1', repeat('d', 64));
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind,
		owner_user_id, connector_id, secret_name, purpose, current_version, created_by_user_id)
	values (v_secret, v_company, v_env_id, v_broker, 'company', null, 'github', 'primary', 'Company GitHub', 1, v_owner);
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope,
		envelope_sha256, created_by_user_id)
	values (v_secret, 1, v_broker, 'company-kek-1', v_envelope, encode(extensions.digest(v_envelope, 'sha256'), 'hex'), v_owner);

	set local session authorization qorpera_secret_broker;
	v_res := public.qorpera_authorize_coding_repository_credential(
		v_broker, repeat('d', 64), v_job_id, v_token, 'exec-1449', v_repo || '{"baseBranch":"qorpera/website-aaaaaaaa"}');
	perform pg_temp.ehcp_assert(v_res ->> 'workerId' = v_job_id::text, 'release branch uses the publish lease');
	v_res := public.qorpera_authorize_coding_repository_credential(
		v_broker, repeat('d', 64), v_job_id, v_token, 'exec-1449', v_repo);
	perform pg_temp.ehcp_assert(v_res ->> 'secretId' = v_secret::text, 'PR uses the same lease');
	begin
		perform public.qorpera_authorize_coding_repository_credential(
			v_broker, repeat('d', 64), v_job_id, v_owner, 'exec-1449', v_repo);
		raise exception 'wrong lease accepted';
	exception when insufficient_privilege then null;
	end;
	begin
		perform public.qorpera_authorize_coding_repository_credential(
			v_broker, repeat('d', 64), v_job_id, v_token, 'exec-1449', v_repo || '{"name":"different"}');
		raise exception 'wrong repository accepted';
	exception when insufficient_privilege then null;
	end;
	reset session authorization;
	update public.qorpera_surface_jobs set lease_expires_at = now() - interval '1 minute' where id = v_job_id;
	set local session authorization qorpera_secret_broker;
	begin
		perform public.qorpera_authorize_coding_repository_credential(
			v_broker, repeat('d', 64), v_job_id, v_token, 'exec-1449', v_repo);
		raise exception 'expired lease accepted';
	exception when insufficient_privilege then null;
	end;
	reset session authorization;
	update public.qorpera_surface_jobs set lease_expires_at = clock_timestamp() + interval '1 minute' where id = v_job_id;
	perform pg_temp.ehcp_assert(not has_function_privilege('authenticated',
		'public.qorpera_surface_complete_publish(uuid,text,text,text,uuid,integer)', 'EXECUTE'), 'PR completion is internal');
	set local role service_role;
	perform public.qorpera_surface_complete_publish(v_job_id, 'published', repeat('a', 40), null, v_token, 42);
	reset role;
	select public.qorpera_surface_summary_json(s) into v_res from public.qorpera_surfaces s where s.id = v_surface_id;
	perform pg_temp.ehcp_assert(v_res ->> 'lastPublishPrNumber' = '42', 'PR number reaches the panel');
	v_res := public.qorpera_surface_trigger_runtime_refresh(v_surface_id, v_owner);
	perform pg_temp.ehcp_assert(v_res ->> 'redeployQueued' = 'false', 'runtime config must not trigger GitHub publication');

	perform pg_temp.ehcp_as(v_owner);
	set local role authenticated;
	v_set := (public.qorpera_start_surface_session(v_surface_id, 'Explore two headers', null, 'member', null, null,
		2, 'Headers', array['Bright', 'Quiet']) ->> 'explorationId')::uuid;
	reset role;
	select id into strict v_first from public.qorpera_surface_sessions where exploration_id = v_set order by id limit 1;
	select id into strict v_second from public.qorpera_surface_sessions where exploration_id = v_set and id <> v_first;
	update public.qorpera_surface_sessions set state = 'ready', base_sha = repeat('a', 40) where exploration_id = v_set;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, parent_sha, head_sha)
	values (v_company, v_surface_id, v_first, 1, 'Bright', 'git_range', repeat('a', 40), repeat('b', 40))
	returning id into v_choice;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, parent_sha, head_sha)
	values (v_company, v_surface_id, v_second, 1, 'Quiet', 'git_range', repeat('a', 40), repeat('c', 40))
	returning id into v_alternative;

	set local role authenticated;
	begin
		perform public.qorpera_approve_surface_change(v_choice);
		raise exception 'An unchosen version must not be approved';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm = 'Choose a version before approving its changes', sqlerrm);
	end;
	begin
		perform public.qorpera_approve_session_all(v_first);
		raise exception 'An unchosen session must not be approved';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm = 'Choose a version before approving its changes', sqlerrm);
	end;
	begin
		perform public.qorpera_ship_surface_track(v_first, true);
		raise exception 'An unchosen track must not be shipped';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm = 'Choose a version before approving its changes', sqlerrm);
	end;
	begin
		perform public.qorpera_combine_surface_tracks(v_surface_id, array[v_first, v_second], true);
		raise exception 'Combining must not land competing versions';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm = 'Choose a version before approving its changes', sqlerrm);
	end;

	v_revision := jsonb_build_object('branchHeadSha', null, 'changes',
		jsonb_build_object(v_choice, jsonb_build_array(repeat('a', 40), repeat('b', 40), 'staged', null)));
	begin
		perform public.qorpera_review_surface_session(v_first, 'choose_exploration', v_set,
			v_revision || jsonb_build_object('branchHeadSha', repeat('d', 40)));
		raise exception 'A different branch head must not close the other versions';
	exception when sqlstate '55000' then null;
	end;
	reset role;
	update public.qorpera_surface_changes set head_sha = repeat('d', 40) where id = v_choice;
	set local role authenticated;
	begin
		perform public.qorpera_review_surface_session(v_first, 'choose_exploration', v_set, v_revision);
		raise exception 'A replacement with the same change ID must invalidate the choice';
	exception when sqlstate '55000' then null;
	end;
	reset role;
	perform pg_temp.ehcp_assert((select state = 'ready' from public.qorpera_surface_sessions where id = v_second),
		'Stale review must leave the other version untouched');
	update public.qorpera_surface_changes set head_sha = repeat('b', 40) where id = v_choice;
	set local role authenticated;
	perform public.qorpera_review_surface_session(v_first, 'choose_exploration', v_set, v_revision);
	begin
		perform public.qorpera_reply_surface_session(v_second, 'Change the font', false, v_alternative);
		raise exception 'A stale reply must not reopen an eliminated version';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm = 'This version is no longer open', sqlerrm);
	end;
	reset role;
	perform pg_temp.ehcp_assert(
		(select status = 'staged' from public.qorpera_surface_changes where id = v_choice)
		and (select state = 'discarded' from public.qorpera_surface_sessions where id = v_second),
		'Choosing keeps the winner staged and closes the other version'
	);
	update public.qorpera_surface_changes set option_group_key = 'heading', option_group_title = 'Heading'
	where id = v_choice;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, parent_sha, head_sha,
		option_group_key, option_group_title)
	values (v_company, v_surface_id, v_first, 2, 'Warm', 'git_range', repeat('a', 40), repeat('e', 40), 'heading', 'Heading')
	returning id into v_option;
	set local role authenticated;
	begin
		perform public.qorpera_review_surface_session(v_first, 'choose_option', v_choice, v_revision);
		raise exception 'An unreviewed new option cannot be discarded';
	exception when sqlstate '55000' then null;
	end;
	perform public.qorpera_review_surface_session(v_first, 'choose_option', v_choice, jsonb_build_object(
		'branchHeadSha', null, 'changes', jsonb_build_object(
			v_choice, jsonb_build_array(repeat('a', 40), repeat('b', 40), 'staged', 'heading'),
			v_option, jsonb_build_array(repeat('a', 40), repeat('e', 40), 'staged', 'heading'))));
	begin
		perform public.qorpera_review_surface_session(v_first, 'approve_all', null, '{}'::jsonb);
		raise exception 'Approving changes without a matching review must fail';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform public.qorpera_review_surface_session(v_first, 'approve_all', null, v_revision);
		raise exception 'An external website approval must include the previewed revision';
	exception when sqlstate '55000' then
		perform pg_temp.ehcp_assert(sqlerrm like 'The website repository changed.%', sqlerrm);
	end;
	perform public.qorpera_review_surface_session(v_first, 'approve_all', null,
		v_revision || jsonb_build_object('websiteBaseSha', repeat('a', 40)));
	reset role;
	perform pg_temp.ehcp_assert(
		(select status in ('merging', 'merged') from public.qorpera_surface_changes where id = v_choice),
		'The chosen layer can be approved'
	);
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind,
		owner_user_id, connector_id, secret_name, purpose, current_version, created_by_user_id)
	values (v_cf_secret, v_company, v_env_id, v_broker, 'company', null, 'cloudflare', 'primary', 'DNS token', 1, v_owner);
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id)
	values (v_cf_secret, 1, v_broker, 'company-kek-1', v_envelope, encode(extensions.digest(v_envelope, 'sha256'), 'hex'), v_owner);
	perform public.qorpera_revoke_company_connector_secrets(v_company);
	perform pg_temp.ehcp_assert(
		(select status = 'revoked' from public.qorpera_cloud_secrets where id = v_cf_secret),
		'Closing a company must revoke its Cloudflare credential'
	);
end $$;
