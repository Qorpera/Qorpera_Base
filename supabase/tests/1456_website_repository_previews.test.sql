-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"

create function pg_temp.connect_site(
	p_surface uuid, p_previous jsonb, p_target text default 'github_pr',
	p_address text default 'https://qorpera.com/', p_github text default 'Qorpera/Qorpera_Website',
	p_branch text default 'master', p_folder text default 'landing'
)
returns jsonb language sql as $$
	select public.qorpera_connect_surface_website(
		p_surface, p_previous, 'qorpera/qorpera-website', p_github, p_branch, p_address, 'vercel', p_target, p_folder
	)
$$;

create function pg_temp.website_as(p_user uuid)
returns void language sql as $$
	select set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, true)::text::void
$$;

create function pg_temp.deployment(
	p_hook uuid, p_payload jsonb, p_verified boolean default true, p_event text default 'deployment_status.created'
) returns void language plpgsql as $$
declare
	v_id uuid := extensions.gen_random_uuid();
	v_body bytea := convert_to(p_payload::text, 'utf8');
begin
	insert into public.qorpera_event_deliveries(
		id, hook_id, profile_id, status, event_type, content_type, body, body_bytes, body_sha256
	) select v_id, h.id, h.profile_id, 'received', p_event, 'application/json', v_body, octet_length(v_body),
		encode(extensions.digest(v_body, 'sha256'), 'hex') from public.qorpera_event_hooks h where h.id = p_hook;
	if p_verified then
		update public.qorpera_event_deliveries
		set status = 'verified', verified_at = clock_timestamp(), delivery_key = 'sig:' || v_id::text
		where id = v_id;
	end if;
end $$;

do $$
declare
	v_profile uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_first constant text := repeat('a', 40);
	v_second constant text := repeat('b', 40);
	v_env uuid;
	v_surface uuid;
	v_site uuid;
	v_review jsonb;
	v_hook uuid;
	v_first_preview uuid;
	v_second_preview uuid;
	v_version uuid;
	v_session uuid;
	v_change uuid;
	v_lease uuid := extensions.gen_random_uuid();
	v_old_builder uuid;
	v_old_worker uuid;
	v_next uuid := extensions.gen_random_uuid();
	v_unrelated uuid := extensions.gen_random_uuid();
	v_peer uuid;
	v_peer_worker uuid;
	v_json jsonb;
	v_deploy jsonb;
	v_role text;
	v_timestamp text;
	v_other_hook uuid;
	v_session_row public.qorpera_surface_sessions%rowtype;
	v_prompt text := 'I would like you to make a different design for the website that''s clearer and brighter.';
begin
	if not (select relrowsecurity from pg_class where oid = 'public.qorpera_website_deployments'::regclass) then
		raise exception 'Deployment receipts must have RLS enabled';
	end if;
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker', 'qorpera_site_relay'] loop
		if has_table_privilege(v_role, 'public.qorpera_website_deployments', 'SELECT,INSERT,UPDATE,DELETE')
			or exists (
				select 1 from pg_proc where pronamespace = 'public'::regnamespace
					and (proname like 'qorpera_website_%' or proname = 'qorpera_queue_website_previews')
					and has_function_privilege(v_role, oid, 'EXECUTE')
			) then
			raise exception 'Deployment internals exposed to %', v_role;
		end if;
	end loop;
	update public.qorpera_site_settings
	set enabled = true, hosts_enabled = true, hosts_domain = 'qorpera.site', domains_enabled = true, public_enabled = true,
		edge_ipv4 = '203.0.113.1', edge_cname_target = 'sites.qorpera.site';
	update public.qorpera_surface_settings set enabled = true where singleton;
	select id into strict v_env from public.qorpera_company_environments where profile_id = v_profile;
	insert into public.qorpera_code_repositories(profile_id, environment_id, owner, name, main_sha, imported_from)
	values (v_profile, v_env, 'qorpera', 'qorpera-website', v_first, jsonb_build_object('commit', v_first) || '{"kind":"github","repository":"Qorpera/Qorpera_Website","branch":"master"}'::jsonb);

	perform pg_temp.website_as(v_owner);
	set local role authenticated;
	v_surface := (public.qorpera_create_surface(
		v_profile, 'Website', 'website', 'live_build', 'website', 'globe', '#111111', null, null, false
	) ->> 'id')::uuid;
	reset role;
	v_site := public.qorpera_surface_ensure_site(v_surface);
	update public.qorpera_surfaces
	set live_head_sha = repeat('a', 40), published_head_sha = repeat('a', 40), auto_publish = true
	where id = v_surface;
	insert into public.qorpera_surface_preview_builders(profile_id, surface_id, member_user_id)
	values (v_profile, v_surface, v_owner) returning id into v_old_builder;
	perform pg_temp.as_service();
	perform public.qorpera_configure_coding_executor(v_env, 'exec-1456', true, array['codex']);
	v_role := public.qorpera_surface_preview_builder_kick(v_old_builder);
	if v_role <> 'ok' then raise exception 'Could not start initial website builder: %', v_role; end if;
	select worker_id into strict v_old_worker from public.qorpera_surface_preview_builders where id = v_old_builder;
	update public.qorpera_coding_sessions set phase = 'completed', finished_at = clock_timestamp() where worker_id = v_old_worker;
	update public.qorpera_runtime_workers set state = 'succeeded', completion_state = 'suppressed',
		result = '{}', reported_at = clock_timestamp() where id = v_old_worker;
	perform pg_temp.website_as(v_owner);
	select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) into strict v_review from public.qorpera_surfaces s where id = v_surface;
	set local role authenticated;
	perform pg_temp.connect_site(v_surface, v_review);
	v_json := public.qorpera_get_surface_workspace(v_surface) -> 'previewState';
	reset role;
	if v_json #>> '{website,commitSha}' is distinct from v_first
		or v_json #>> '{website,frame,status}' is distinct from 'composing'
		or v_json #>> '{website,address}' is distinct from 'https://qorpera.com'
		or v_json #>> '{website,repositorySubpath}' is distinct from 'landing'
		or v_json #>> '{primary,status}' is distinct from 'live_baseline'
		or v_json #> '{website,deployed}' is distinct from 'null'::jsonb then
		raise exception 'Connecting must queue one clean build and must not invent a deployment: %', v_json;
	end if;
	v_first_preview := (v_json #>> '{website,frame,previewId}')::uuid;
	update public.qorpera_surface_previews
	set status = 'building', lease_token = extensions.gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '1 minute'
	where id = v_first_preview;
	set local role authenticated;
	begin
		perform public.qorpera_bind_surface_repository(v_surface, 'qorpera/qorpera-website', 'other', 'master');
		raise exception 'An active builder was allowed to write through a repository switch';
	exception when sqlstate '55000' then
		if sqlerrm not like 'A website preview is building.%' then raise; end if;
	end;
	reset role;
	if not exists (select 1 from public.qorpera_surface_preview_builders where id = v_old_builder and member_user_id is null) then
		raise exception 'Rebinding must retire the worker pinned to the original repository';
	end if;
	begin
		update public.qorpera_surface_preview_builders set member_user_id = v_owner where id = v_old_builder;
		update public.qorpera_surface_previews set lease_token = v_lease where id = v_first_preview;
		perform pg_temp.as_service();
		set local role service_role;
		v_json := public.qorpera_surface_request_build('preview', v_first_preview, v_lease, v_first, repeat('f', 40),
			'{"run":"npm ci && npm run build","cwd":".","folder":"dist","timeoutSeconds":180}');
		reset role;
		if v_json ->> 'state' is distinct from 'waiting' or not exists (
			select 1 from public.qorpera_surface_preview_builders b
			join public.qorpera_coding_sessions cs on cs.worker_id = b.worker_id
			where b.surface_id = v_surface and b.member_user_id = v_owner and b.worker_id <> v_old_worker
				and cs.repository ->> 'owner' = 'qorpera' and cs.repository ->> 'name' = 'qorpera-website'
		) then
			raise exception 'A site switched before this migration needs a new worker on its next build: %', v_json;
		end if;
		raise sqlstate 'PT001' using message = 'Restore the leased preview for the remaining assertions';
	exception when sqlstate 'PT001' then null;
	end;
	update public.qorpera_surface_previews set status = 'composing', lease_token = null, lease_expires_at = null where id = v_first_preview;
	if not public.qorpera_surface_preview_selected(v_first_preview) then
		raise exception 'Clean preview dropped before a member toggled a layer';
	end if;
	insert into public.qorpera_company_site_versions(
		site_id, state, first_publish, source_path, manifest_sha256, file_count, total_bytes, tree, change, main_sha, listed
	) values (
		v_site, 'ready', false, 'code/qorpera/qorpera-website/landing', repeat('d', 64), 1, 100, repeat('1', 40), 1, v_first, true
	) returning id into v_version;
	update public.qorpera_surface_previews set status = 'ready', site_version_id = v_version where id = v_first_preview;
	insert into public.qorpera_event_hooks(profile_id, environment_id, name, purpose, proof, address, status, created_by_user_id)
	values (v_profile, v_env, 'website-deployments', 'GitHub sync', 'github', repeat('k', 43), 'active', v_owner)
	returning id into v_hook;
	insert into public.qorpera_github_autosyncs(profile_id, environment_id, owner, name, github_repo, branch, state, hook_id)
	values (v_profile, v_env, 'qorpera', 'qorpera-website', 'Qorpera/Qorpera_Website', 'master', 'on', v_hook);
	v_timestamp := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
	v_deploy := jsonb_build_object(
		'action', 'created', 'repository', jsonb_build_object('full_name', 'qorpera/qorpera_website'),
		'deployment', jsonb_build_object('sha', v_first, 'created_at', v_timestamp, 'environment', 'Production', 'production_environment', true),
		'deployment_status', jsonb_build_object(
			'id', 12, 'state', 'success', 'environment_url', 'https://qorpera.com/', 'created_at', v_timestamp
		)
	);
	insert into public.qorpera_event_hooks(profile_id, environment_id, name, purpose, proof, address, status, created_by_user_id)
	values (v_profile, v_env, 'website-other', 'Another hook', 'github', repeat('m', 43), 'active', v_owner)
	returning id into v_other_hook;
	perform pg_temp.deployment(v_other_hook, v_deploy);
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment,created_at}', '"2025-01-02T03:04:05Z"'));
	perform pg_temp.deployment(v_hook, v_deploy, false);
	perform pg_temp.deployment(v_hook, v_deploy, true, 'push');
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,state}', '"failure"'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment,environment}', '"Preview"'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment,production_environment}', 'false'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment,transient_environment}', 'true'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,environment_url}', '"https://qorpera.com.example.test/"'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{repository,full_name}', '"Qorpera/Another"'));
	if exists (select 1 from public.qorpera_website_deployments where surface_id = v_surface) then
		raise exception 'Unverified, unrelated or unsuccessful delivery recorded a deployment';
	end if;
	perform pg_temp.deployment(v_hook, v_deploy);
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface);
	reset role;
	if v_json #>> '{website,deployed,commitSha}' is distinct from v_first
		or v_json #> '{website,deployed,frame}' is distinct from v_json #> '{website,frame}'
		or v_json #>> '{website,frame,status}' is distinct from 'ready'
		or (select count(*) from public.qorpera_surface_previews where surface_id = v_surface) <> 1 then
		raise exception 'Identical revisions must share one clean build: %', v_json;
	end if;
	update public.qorpera_code_repositories set last_main = v_second where environment_id = v_env;
	update public.qorpera_surfaces set live_head_sha = v_first, published_head_sha = v_second where id = v_surface;
	select public.qorpera_surface_publish_snapshot(s) into strict v_review from public.qorpera_surfaces s where id = v_surface;
	if public.qorpera_surface_base_fingerprint((select s from public.qorpera_surfaces s where id = v_surface)) is distinct from v_second then
		raise exception 'Reconciliations must follow the latest imported change ahead of maintenance';
	end if;
	set local role authenticated;
	begin
		perform public.qorpera_publish_reviewed_surface(v_surface, v_review);
		raise exception 'A review of a stale head published a different revision';
	exception when sqlstate '55000' then
		if sqlerrm not like 'The website repository changed.%' then raise; end if;
	end;
	reset role;
	v_deploy := jsonb_set(v_deploy, '{deployment,sha}', to_jsonb(v_second));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,id}', '11'));
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,created_at}', '"2026-03-04T05:33:59Z"'));
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface);
	reset role;
	v_second_preview := (v_json #>> '{website,frame,previewId}')::uuid;
	if v_json #>> '{website,commitSha}' is distinct from v_second
		or v_json #>> '{website,deployed,commitSha}' is distinct from v_first
		or v_json #>> '{website,deployed,frame,previewId}' is distinct from v_first_preview::text
		or v_second_preview is null or v_second_preview = v_first_preview
		or not public.qorpera_surface_preview_selected(v_first_preview)
		or not public.qorpera_surface_preview_selected(v_second_preview) then
		raise exception 'An unshipped head, PR, push or old event cannot move the deployment: %', v_json;
	end if;
	set local role authenticated;
	v_json := public.qorpera_start_surface_session(v_surface, v_prompt);
	reset role;
	select * into strict v_session_row from public.qorpera_surface_sessions where id = (v_json ->> 'id')::uuid;
	if v_json ->> 'title' is distinct from 'Redesign the website' or v_json ->> 'prompt' is distinct from v_prompt
		or v_session_row.title is distinct from 'Redesign the website' or v_session_row.base_sha is distinct from v_second
		or not v_session_row.website_auto_title then
		raise exception 'Starting a session must keep the original prompt, a concise name and the current base: %', v_json;
	end if;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, parent_sha, head_sha)
	values (v_profile, v_surface, v_session_row.id, 1, 'A more Apple-inspired Qorpera website', 'git_range', 'staged',
		v_second, repeat('f', 40)) returning id into v_change;
	if public.qorpera_surface_session_json(v_session_row) ->> 'title' is distinct from 'Apple-inspired Qorpera website' then
		raise exception 'The proposal should refine a generated session title';
	end if;
	update public.qorpera_surface_changes set title = 'Simpler homepage' where id = v_change;
	if public.qorpera_surface_session_json(v_session_row) ->> 'title' is distinct from 'Simpler homepage'
		or public.qorpera_website_session_title(v_session_row, '[
			{"title":"Grid","status":"staged","optionGroupTitle":"Product layout"},
			{"title":"List","status":"staged","optionGroupTitle":"Product layout"}
		]') is distinct from 'Product layout'
		or public.qorpera_website_session_title(v_session_row, '[
			{"title":"Grid","status":"discarded"},{"title":"List","status":"staged"}
		]') is distinct from 'List'
		or public.qorpera_website_session_title(v_session_row, '[
			{"title":"Grid","status":"staged"},{"title":"Footer","status":"staged"}
		]') is distinct from v_session_row.title then
		raise exception 'Replacement edits, options and distinct deliverables must keep useful names';
	end if;
	v_session_row.website_auto_title := null;
	v_session_row.title := left(v_session_row.prompt, 80);
	if public.qorpera_surface_session_json(v_session_row) ->> 'title' is distinct from 'Simpler homepage' then
		raise exception 'Older clipped prompts should display the existing change title';
	end if;
	set local role authenticated;
	v_json := public.qorpera_start_surface_session(v_surface, v_prompt, 'Redesign the website');
	reset role;
	select * into strict v_session_row from public.qorpera_surface_sessions where id = (v_json ->> 'id')::uuid;
	if v_session_row.website_auto_title is distinct from false
		or public.qorpera_website_session_title(v_session_row, '[{"title":"Hero","status":"staged"}]') is distinct from 'Redesign the website' then
		raise exception 'An explicit title must survive edits even when identical to the automatic suggestion';
	end if;
	if public.qorpera_website_brief(E'Re: [Pricing]\nTry again') <> 'Pricing'
		or public.qorpera_website_brief('Kan du lige gøre forsiden lysere? Brug vores blå farve.') <> 'Gøre forsiden lysere'
		or public.qorpera_website_brief('https://qorpera.com/') <> 'Website' then
		raise exception 'Titles must handle follow-ups, Danish and links';
	end if;
	v_json := public.qorpera_service_start_surface_session(v_profile, v_surface, 'Please simplify pricing', null,
		'cofounder', null, 2, null, array['Bold type', null], null);
	select * into strict v_session_row from public.qorpera_surface_sessions where id = (v_json ->> 'sessionId')::uuid;
	if v_session_row.exploration_variant_label is distinct from 'Direction 2'
		or public.qorpera_website_session_title(v_session_row, '[{"title":"More space","status":"staged"}]') is distinct from 'More space'
		or not exists (select 1 from public.qorpera_surface_sessions where exploration_id = v_session_row.exploration_id
			and title = 'Bold type' and not website_auto_title) then
		raise exception 'Default directions should adopt concrete names while named variants keep theirs';
	end if;
	update public.qorpera_surface_previews set status = 'failed' where id = v_second_preview;
	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
	) values (v_profile, v_surface, 'Update', 'Update hero', 'member', 'ready', v_second, repeat('c', 40))
	returning id into v_session;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, parent_sha, head_sha)
	values (v_profile, v_surface, v_session, 1, 'Hero', 'git_range', 'staged', v_second, repeat('c', 40))
	returning id into v_change;
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface, array[v_change]);
	if v_json #>> '{primary,previewId}' is distinct from
		public.qorpera_get_surface_workspace(v_surface) #>> '{previewState,primary,previewId}' then
		raise exception 'Workspace and selection must agree on the composition';
	end if;
	reset role;
	if v_json #>> '{website,frame,status}' is distinct from 'failed' or not exists (
		select 1 from public.qorpera_surface_previews
		where id = (v_json #>> '{primary,previewId}')::uuid and base_sha = v_second
			and selected_change_ids = array[v_change] and public.qorpera_surface_preview_selected(id)
	) then
		raise exception 'Layers must build on the clean working revision, independently of live: %', v_json;
	end if;
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface);
	reset role;
	if v_json #>> '{website,frame,status}' is distinct from 'composing'
		or v_json #>> '{website,frame,previewId}' is distinct from v_second_preview::text
		or v_json #>> '{website,deployed,frame,status}' is distinct from 'ready' then
		raise exception 'Retry should rebuild only the failed revision: %', v_json;
	end if;
	update public.qorpera_surface_previews set status = 'ready', site_version_id = v_version where id = v_second_preview;
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface);
	if public.qorpera_mint_surface_preview_pass(v_first_preview) ->> 'doorActionUrl' not like 'https://%--p7.%'
		or public.qorpera_mint_surface_preview_pass(v_second_preview) ->> 'doorActionUrl' not like 'https://%--p6.%' then
		raise exception 'Deployed copy and repository preview must use dedicated cookie slots';
	end if;
	reset role;
	if v_json #>> '{website,frame,previewId}' is distinct from v_second_preview::text
		or v_json #>> '{website,frame,status}' is distinct from 'ready' then
		raise exception 'Identical artifacts across different commits must not cause endless rebuilds';
	end if;
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,id}', '13'));
	set local role authenticated;
	v_json := public.qorpera_get_surface_workspace(v_surface) #> '{previewState,website}';
	reset role;
	if v_json #>> '{deployed,commitSha}' is distinct from v_second
		or public.qorpera_surface_preview_selected(v_first_preview) then
		raise exception 'Only a newer deployment can supersede the verified revision: %', v_json;
	end if;
	perform pg_temp.deployment(v_hook, jsonb_set(jsonb_set(v_deploy, '{deployment_status,id}', '14'),
		'{deployment,sha}', to_jsonb(repeat('e', 40))));
	set local role authenticated;
	v_json := public.qorpera_set_preview_selection(v_surface);
	reset role;
	if v_json #> '{website,deployed}' is distinct from 'null'::jsonb or exists (
		select 1 from public.qorpera_surface_previews where surface_id = v_surface and base_sha = repeat('e', 40)
	) then
		raise exception 'A revision outside the connected repository must never be built';
	end if;
	update public.qorpera_surface_sessions set state = 'running', lease_token = v_lease,
		lease_expires_at = clock_timestamp() + interval '1 minute' where id = v_session;
	v_json := public.qorpera_native_surface_read_session_turn(v_profile, v_session, v_lease);
	if v_json ->> 'mainSha' is distinct from v_second then
		raise exception 'An agent follow-up must start from the previewed website, not the last release';
	end if;
	update public.qorpera_surface_sessions set state = 'ready', lease_token = null, lease_expires_at = null where id = v_session;
	foreach v_peer in array array[v_next, v_unrelated] loop
		insert into public.qorpera_surface_sessions(
			id, profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
		) values (v_peer, v_profile, v_surface, 'Peer', 'Edit section', 'member', 'ready', v_second, repeat('5', 40));
		insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, parent_sha, head_sha)
		values (v_profile, v_surface, v_peer, 1, 'Section', 'git_range', 'staged', v_second, repeat('5', 40));
	end loop;
	foreach v_peer in array array[v_session, v_next, v_unrelated] loop
		insert into public.qorpera_runtime_workers(
			profile_id, environment_id, staff_agent_id, worker_key, species, title, access, revival, dispatch, state,
			sequence, requested_by_user_id, owner_user_id, surface_backed, surface_session_id,
			owner_sponsor_binding_id, owner_sponsor_version
		)
		select w.profile_id, w.environment_id, w.staff_agent_id, 'website-' || v_peer::text, w.species, 'Section',
			'read', 'each', '{"goal":"Edit section"}', 'active', 1, v_owner, v_owner, true, v_peer, sv.binding_id, sv.version
		from public.qorpera_runtime_workers w
		join public.qorpera_execution_sponsor_bindings sb on sb.profile_id = w.profile_id
		join public.qorpera_execution_sponsor_versions sv on sv.binding_id = sb.id
		where w.id = v_old_worker order by sv.version desc limit 1 returning id into strict v_peer_worker;
		update public.qorpera_surface_sessions set worker_id = v_peer_worker where id = v_peer;
	end loop;
	v_review := jsonb_build_object(
		'branchHeadSha', repeat('c', 40), 'websiteBaseSha', v_first,
		'websiteFollowing', jsonb_build_array(v_next),
		'changes', jsonb_build_object(v_change, jsonb_build_array(v_second, repeat('c', 40), 'staged', null))
	);
	set local role authenticated;
	begin
		perform public.qorpera_review_surface_session(v_session, 'approve_all', null, v_review);
		raise exception 'A stale website approval passed';
	exception when sqlstate '55000' then
		if sqlerrm not like 'The website repository changed.%' then raise; end if;
	end;
	begin
		perform public.qorpera_review_surface_session(v_session, 'approve_all', null,
			v_review || jsonb_build_object('websiteBaseSha', v_second, 'websiteFollowing', jsonb_build_array(v_session)));
		raise exception 'An unvalidated peer exemption passed';
	exception when sqlstate '55000' then
		if sqlerrm not like 'The versions changed.%' then raise; end if;
	end;
	reset role;
	update public.qorpera_surface_changes set preview_base_change_ids = array(
		select id from public.qorpera_surface_changes where session_id = v_unrelated
	) where id = v_change;
	set local role authenticated;
	begin
		perform public.qorpera_review_surface_session(v_session, 'approve_all', null,
			jsonb_set(v_review, '{websiteBaseSha}', to_jsonb(v_second)));
		raise exception 'A review that depends on an omitted change scheduled an automatic merge';
	exception when sqlstate '55000' then
		if sqlerrm not like 'Preview this change on its own first.%' then raise; end if;
	end;
	reset role;
	declare v_detail text; v_shown jsonb := jsonb_build_object(v_change, (select head_sha from public.qorpera_surface_changes where id = v_change));
	begin
		set local role authenticated;
		begin
			perform public.qorpera_answer_shown_work(v_session, v_shown, true);
			raise exception 'A yes passed that depends on a change nobody has answered';
		exception when sqlstate '55000' then
			get stacked diagnostics v_detail = pg_exception_detail;
			if v_detail <> 'built_on_waiting' or sqlerrm <> 'Section' then raise; end if;
		end;
		reset role;
		update public.qorpera_surface_changes set status = 'discarded' where session_id = v_unrelated;
		set local role authenticated;
		begin
			perform public.qorpera_answer_shown_work(v_session, v_shown, true);
			raise exception 'A yes passed that depends on a change that was thrown away';
		exception when sqlstate '55000' then
			get stacked diagnostics v_detail = pg_exception_detail;
			if v_detail <> 'built_on_gone' or sqlerrm <> 'Section' then raise; end if;
		end;
		reset role;
		update public.qorpera_surface_changes set status = 'staged' where session_id = v_unrelated;
	end;
	reset role;
	update public.qorpera_surface_changes set preview_base_change_ids = '{}' where id = v_change;
	set local role authenticated;
	perform public.qorpera_review_surface_session(v_session, 'approve_all', null,
		jsonb_set(v_review, '{websiteBaseSha}', to_jsonb(v_second)));
	reset role;
	update public.qorpera_code_repositories set last_main = repeat('d', 40) where environment_id = v_env;
	perform pg_temp.as_service();
	v_json := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo');
	if not exists (
		select 1 from jsonb_array_elements(v_json -> 'merges') m
		where m ->> 'sessionId' = v_session::text and m ->> 'expectMainSha' = v_second
			and not exists (select 1 from jsonb_array_elements(m -> 'peerSessions') peer where peer ->> 'sessionId' = v_next::text)
			and exists (select 1 from jsonb_array_elements(m -> 'peerSessions') peer where peer ->> 'sessionId' = v_unrelated::text)
	) then
		raise exception 'The worker must check the reviewed website head even when another commit arrives: %', v_json -> 'merges';
	end if;
	select m into strict v_json from jsonb_array_elements(v_json -> 'merges') m where m ->> 'sessionId' = v_session::text;
	perform public.qorpera_surface_complete_merge((v_json ->> 'jobId')::uuid, 'conflicted', v_second, null, v_change,
		array['landing/index.html'], 'Header changed', null, (v_json ->> 'leaseToken')::uuid);
	if not exists (select 1 from public.qorpera_surface_changes where id = v_change and status = 'conflicted'
		and conflict_paths = array['landing/index.html']) or exists (
		select 1 from public.qorpera_surface_reconciliations
		where surface_id = v_surface and (auto_approve_after or auto_publish_after)
	) or exists (
		select 1 from public.qorpera_surface_jobs
		where surface_id = v_surface and kind in ('land_change', 'publish_surface') and status in ('queued', 'running')
	) then
		raise exception 'A conflict needs fresh review before the approved website can be merged or published';
	end if;
	update public.qorpera_code_repositories set last_main = v_second where environment_id = v_env;
	perform pg_temp.website_as(v_owner);
	update public.qorpera_surfaces set repository_subpath = 'other' where id = v_surface;
	perform pg_temp.deployment(v_hook, jsonb_set(v_deploy, '{deployment_status,id}', '15'));
	if exists (select 1 from public.qorpera_website_deployments where surface_id = v_surface) then
		raise exception 'An old deployment must not certify a different folder';
	end if;
	v_timestamp := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
	perform pg_temp.deployment(v_hook, jsonb_set(jsonb_set(v_deploy, '{deployment,created_at}', to_jsonb(v_timestamp)),
		'{deployment_status,created_at}', to_jsonb(v_timestamp)));
	if not exists (select 1 from public.qorpera_website_deployments where surface_id = v_surface and commit_sha = v_second) then
		raise exception 'A fresh verified deployment should replace a forgotten one';
	end if;
	update public.qorpera_surfaces set external_host_url = 'https://other.example.test' where id = v_surface;
	if exists (select 1 from public.qorpera_website_deployments where surface_id = v_surface) then
		raise exception 'Changing the public address must forget the old deployment';
	end if;
	update public.qorpera_surfaces set publish_target = 'qorpera_edge', external_host_url = null, external_host_provider = null
	where id = v_surface;
	set local role authenticated;
	v_json := public.qorpera_get_surface_workspace(v_surface) -> 'previewState';
	reset role;
	if v_json -> 'website' is distinct from 'null'::jsonb then raise exception 'Edge must retain its live baseline'; end if;
end $$;
