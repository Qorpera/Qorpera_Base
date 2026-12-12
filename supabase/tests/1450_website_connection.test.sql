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

create function pg_temp.website_preview(p_surface uuid)
returns public.qorpera_surface_previews language sql as $$
	select public.qorpera_surface_upsert_preview(s, null, '{}'::uuid[], null)
	from public.qorpera_surfaces s where s.id = p_surface
$$;

do $$
declare
	v_profile uuid := (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid;
	v_owner constant uuid := '85600000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '14500000-0000-4000-8000-000000000002';
	v_env uuid;
	v_surface uuid;
	v_site uuid;
	v_idle uuid;
	v_blocker uuid;
	v_earlier uuid;
	v_review jsonb;
	v_next jsonb;
	v_response jsonb;
	v_previous_preview public.qorpera_surface_previews%rowtype;
	v_preview public.qorpera_surface_previews%rowtype;
	v_host text;
	v_role text;
	v_scenario text;
begin
	foreach v_role in array array['public', 'anon', 'authenticated', 'service_role', 'qorpera_secret_broker', 'qorpera_site_relay'] loop
		if has_function_privilege(v_role, 'public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)', 'EXECUTE')
			<> (v_role = 'authenticated') then
			raise exception 'Wrong website connection grant for %', v_role;
		end if;
		if v_role <> 'public' and has_table_privilege(v_role, 'public.qorpera_company_site_domains', 'INSERT,UPDATE,DELETE') then
			raise exception 'Unexpected write access to managed domains for %', v_role;
		end if;
	end loop;
	update public.qorpera_site_settings
	set enabled = true, hosts_enabled = true, hosts_domain = 'qorpera.site', domains_enabled = true, public_enabled = true,
		edge_ipv4 = '203.0.113.1', edge_cname_target = 'sites.qorpera.site';
	update public.qorpera_surface_settings set enabled = true where singleton;
	select id into strict v_env from public.qorpera_company_environments where profile_id = v_profile;
	insert into auth.users(id, email) values (v_viewer, 'viewer-1450@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_profile, v_viewer, 'viewer-1450@example.test', 'Viewer', 'viewer');
	insert into public.qorpera_code_repositories(profile_id, environment_id, owner, name, imported_from)
	values (v_profile, v_env, 'qorpera', 'qorpera-website', '{"kind":"github","repository":"Qorpera/Qorpera_Website","branch":"master"}');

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
	select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) into strict v_review from public.qorpera_surfaces s where id = v_surface;
	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
	) values (v_profile, v_surface, 'Finished research', 'Read only', 'cofounder', 'ready', repeat('a', 40), repeat('a', 40))
	returning id into v_idle;
	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
	) values (v_profile, v_surface, 'Previous conversation', 'Finished', 'member', 'completed', repeat('a', 40), repeat('a', 40))
	returning id into v_earlier;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body)
	values (v_profile, v_idle, 'member', v_owner, 'Keep this conversation');
	insert into public.qorpera_member_surface_state(user_id, surface_id, selected_session_id, compare_session_ids)
	values (v_owner, v_surface, v_idle, array[v_idle])
	on conflict (user_id, surface_id) do update set selected_session_id = v_idle, compare_session_ids = array[v_idle];
	v_previous_preview := pg_temp.website_preview(v_surface);
	update public.qorpera_surface_previews set status = 'ready' where id = v_previous_preview.id;

	perform pg_temp.website_as(v_viewer);
	set local role authenticated;
	begin
		perform pg_temp.connect_site(v_surface, v_review);
		raise exception 'A viewer must not switch repositories';
	exception when insufficient_privilege then null;
	end;
	perform pg_temp.website_as(v_owner);
	begin
		perform pg_temp.connect_site(v_surface, v_review || '{"liveHeadSha":null}');
		raise exception 'Stale source settings accepted';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_review || '{"autoPublish":false}');
		raise exception 'An unreviewed publishing setting changed';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_review, p_github => 'Other/Website');
		raise exception 'Unreviewed GitHub repository accepted';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_review, p_branch => 'main');
		raise exception 'Unreviewed remote branch accepted';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_review, p_folder => '../private');
		raise exception 'Unsafe website folder accepted';
	exception when sqlstate '22023' then
		if sqlerrm <> 'Use a relative subfolder like packages/web.' then raise; end if;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_review, p_address => 'http://example.test');
		raise exception 'An invalid host should fail after trying the binding';
	exception when sqlstate '22023' then
		if sqlerrm <> 'EXTERNAL_HOST_URL_INVALID' then raise; end if;
	end;
	reset role;
	if (select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) from public.qorpera_surfaces s where id = v_surface) is distinct from v_review
		or not exists (select 1 from public.qorpera_surface_sessions where id = v_idle and state = 'ready' and not closed_for_repository_switch)
		or not exists (select 1 from public.qorpera_member_surface_state where surface_id = v_surface and selected_session_id = v_idle) then
		raise exception 'Failed connection must roll back source, session and selection';
	end if;

	foreach v_scenario in array array['chat','new-commit','proposal','running','edits','unpublished','pending-job'] loop
		begin
			insert into public.qorpera_surface_sessions(
				profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha, has_active_chat
			) values (
				v_profile, v_surface, 'Work in progress', 'Keep me', 'member',
				case when v_scenario = 'running' then 'running' else 'ready' end, repeat('a', 40),
				case when v_scenario = 'new-commit' then repeat('b', 40) else repeat('a', 40) end, v_scenario = 'chat'
			) returning id into v_blocker;
			if v_scenario = 'proposal' then
				with proposal as (
					insert into public.qorpera_surface_explorations(profile_id, surface_id, title) values (v_profile,v_surface,'Options')
					returning id
				)
				update public.qorpera_surface_sessions set exploration_id = (select id from proposal) where id = v_blocker;
			elsif v_scenario = 'edits' then
				insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, parent_sha, head_sha)
				values (v_profile, v_surface, v_blocker, 1, 'Real edit', 'git_range', repeat('a', 40), repeat('c', 40));
			elsif v_scenario = 'unpublished' then
				update public.qorpera_surfaces set published_head_sha = repeat('b', 40) where id = v_surface;
			elsif v_scenario = 'pending-job' then
				insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, status, payload)
				values (v_profile, v_surface, 'publish_surface', 'queued', '{}'::jsonb);
			end if;
			set local role authenticated;
			perform pg_temp.connect_site(v_surface, v_review);
			raise exception 'Switch lost work in scenario %', v_scenario;
		exception when sqlstate '55000' then
			if sqlerrm not in (
				'Finish open website conversations and review their layers before switching repositories.',
				'Review and publish or undo unpublished changes before switching repositories.',
				'Wait for website jobs to finish before switching repositories.'
			) then raise; end if;
		end;
	end loop;

	v_preview := pg_temp.website_preview(v_surface);
	if v_preview.id is distinct from v_previous_preview.id or v_preview.status is distinct from 'ready' then
		raise exception 'A rejected connection must preserve the previous preview';
	end if;
	set local role authenticated;
	v_response := pg_temp.connect_site(v_surface, v_review);
	reset role;
	v_preview := pg_temp.website_preview(v_surface);
	if v_preview.id = v_previous_preview.id or v_preview.short_host_id = v_previous_preview.short_host_id
		or v_preview.status is distinct from 'composing'
		or exists (select 1 from public.qorpera_surface_previews where id = v_previous_preview.id and expires_at > clock_timestamp()) then
		raise exception 'A repository switch must not revive the previous ready preview';
	end if;
	if v_response ->> 'defaultBranch' is distinct from 'master' or v_response ->> 'repositoryKey' is distinct from 'qorpera/qorpera-website'
		or v_response ->> 'repositorySubpath' is distinct from 'landing' or v_response ->> 'externalHostProvider' is distinct from 'vercel'
		or v_response ->> 'publishTarget' is distinct from 'github_pr' or v_response ->> 'externalHostUrl' is distinct from 'https://qorpera.com'
		or v_response ->> 'autoPublish' is distinct from 'false' or v_response ->> 'liveHeadSha' is not null then
		raise exception 'Website connected to the wrong destination';
	end if;
	if not exists (select 1 from public.qorpera_surface_sessions where id = v_idle and state = 'completed' and closed_at is not null and closed_for_repository_switch)
		or not exists (select 1 from public.qorpera_surface_session_messages where session_id = v_idle and body = 'Keep this conversation')
		or exists (select 1 from public.qorpera_member_surface_state where surface_id = v_surface and (selected_session_id is not null or cardinality(compare_session_ids) <> 0))
		or exists (select 1 from public.qorpera_surface_jobs where surface_id = v_surface) then
		raise exception 'Keep idle conversation history and clear stale selection without starting any job';
	end if;
	select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) into strict v_next from public.qorpera_surfaces s where id = v_surface;
	set local role authenticated;
	begin
		perform public.qorpera_reply_surface_session(v_idle, 'Wrong branch', true, null);
		raise exception 'Conversation reopened on another repository';
	exception when sqlstate '55000' then null;
	end;
	begin
		perform public.qorpera_reply_surface_session(v_earlier, 'Resume on new repository', true, null);
		raise exception 'Earlier conversation reopened on another repository';
	exception when sqlstate '55000' then
		if sqlerrm <> 'This conversation belongs to the previous repository. Start a new change.' then raise; end if;
	end;
	begin
		perform pg_temp.connect_site(v_surface, v_next || '{"publishTarget":"github_push"}', 'qorpera_edge');
		raise exception 'Target-only changes must check the previous publishing settings';
	exception when sqlstate '55000' then
		if sqlerrm <> 'Publishing settings changed. Reopen the guide to review them.' then raise; end if;
	end;
	perform pg_temp.connect_site(v_surface, v_next, 'qorpera_edge');
	foreach v_host in array array['qorpera.com', 'QORPERA.COM.', 'api.qorpera.com', 'app.qorpera.com', 'qorpera.site', 'foo.qorpera.site'] loop
		begin
			perform public.qorpera_add_company_site_domain(v_site, v_host, true, true);
			raise exception 'A member claimed a reserved hostname %', v_host;
		exception when sqlstate '22023' then
			if sqlerrm <> 'DOMAIN_INVALID' then raise; end if;
		end;
	end loop;
	reset role;
	if exists (select 1 from public.qorpera_company_site_domains where site_id = v_site) then
		raise exception 'Connecting an external host must not modify DNS';
	end if;
	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
	) values (v_profile, v_surface, 'New conversation', 'Here', 'member', 'completed', repeat('b', 40), repeat('b', 40))
	returning id into v_blocker;
	v_previous_preview := v_preview;
	update public.qorpera_surface_previews set status = 'ready', expires_at = clock_timestamp() - interval '1 minute'
	where id = v_previous_preview.id;
	set local role authenticated;
	perform public.qorpera_bind_surface_repository(v_surface, 'qorpera/qorpera-website', 'another-folder', 'master');
	reset role;
	v_preview := pg_temp.website_preview(v_surface);
	if v_preview.id = v_previous_preview.id or v_preview.short_host_id = v_previous_preview.short_host_id
		or v_preview.status is distinct from 'composing' then
		raise exception 'A folder switch must not revive a previously expired preview';
	end if;
	if not exists (select 1 from public.qorpera_surface_sessions where id = v_blocker and closed_for_repository_switch) then
		raise exception 'Older bind path must fence previous folder conversations too';
	end if;

	set local role authenticated;
	v_surface := (public.qorpera_create_surface(v_profile, 'Marketing', 'marketing') ->> 'id')::uuid;
	reset role;
	select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) into strict v_review from public.qorpera_surfaces s
	where id = v_surface and surface_kind = 'custom' and icon = 'globe';
	insert into public.qorpera_surface_sessions(profile_id, surface_id, title, prompt, origin_kind, state)
	values (v_profile, v_surface, 'Previous marketing work', 'Finished', 'member', 'completed')
	returning id into v_earlier;
	set local role authenticated;
	v_response := pg_temp.connect_site(v_surface, v_review);
	reset role;
	if v_response ->> 'publishTarget' is distinct from 'github_pr'
		or not exists (select 1 from public.qorpera_surface_sessions where id = v_earlier and closed_for_repository_switch) then
		raise exception 'Default marketing websites must connect and fence previous conversations';
	end if;
	insert into public.qorpera_surface_sessions(
		profile_id, surface_id, title, prompt, origin_kind, state, base_sha, branch_head_sha
	) values (v_profile, v_surface, 'New marketing work', 'Read only', 'member', 'ready', repeat('c', 40), repeat('c', 40))
	returning id into v_idle;
	select public.qorpera_surface_publish_snapshot(s) || jsonb_build_object(
		'externalHostProvider', s.external_host_provider, 'autoPublish', s.auto_publish
	) into strict v_review from public.qorpera_surfaces s where id = v_surface;
	set local role authenticated;
	begin
		perform public.qorpera_connect_surface_website(
			v_surface, v_review, null, null, null, 'https://qorpera.com', 'vercel', 'qorpera_edge', ''
		);
		raise exception 'A partial repository selection must not enter the host-only path';
	exception when sqlstate '22023' then
		if sqlerrm <> 'Choose a repository, branch and site address' then raise; end if;
	end;
	v_response := public.qorpera_connect_surface_website(
		v_surface, v_review, null, null, null, 'https://qorpera.com', 'vercel', 'qorpera_edge', null
	);
	if v_response ->> 'publishTarget' is distinct from 'qorpera_edge'
		or v_response ->> 'externalHostUrl' is distinct from 'https://qorpera.com' then
		raise exception 'Host-only target change lost the connected address';
	end if;
	begin
		perform public.qorpera_connect_surface_website(v_surface, v_review, null, null, null, null, null, 'qorpera_edge', null);
		raise exception 'A stale disconnect overwrote a newer target';
	exception when sqlstate '55000' then
		if sqlerrm <> 'Publishing settings changed. Reopen the guide to review them.' then raise; end if;
	end;
	v_next := v_review || '{"publishTarget":"qorpera_edge"}';
	v_response := public.qorpera_connect_surface_website(v_surface, v_next, null, null, null, null, null, 'qorpera_edge', null);
	reset role;
	if v_response ->> 'externalHostUrl' is not null or v_response ->> 'externalHostProvider' is not null
		or v_response ->> 'repositoryKey' is distinct from 'qorpera/qorpera-website'
		or v_response ->> 'repositorySubpath' is distinct from 'landing'
		or v_response ->> 'defaultBranch' is distinct from 'master'
		or not exists (select 1 from public.qorpera_surface_sessions where id = v_idle and state = 'ready' and not closed_for_repository_switch) then
		raise exception 'Disconnect must retain the repository, branch, folder and open conversations';
	end if;

	set local role authenticated;
	foreach v_surface in array array[
		(public.qorpera_create_surface(v_profile, 'Product', 'product', 'live_build', 'web_app', 'globe') ->> 'id')::uuid,
		(public.qorpera_create_surface(v_profile, 'Marketing portal', 'marketing-portal') ->> 'id')::uuid
	] loop
		begin
			perform pg_temp.connect_site(v_surface, null);
			raise exception 'A globe icon must not qualify an explicit or inferred app as a website';
		exception when sqlstate '22023' then
			if sqlerrm <> 'Choose an active website before connecting a repository' then raise; end if;
		end;
	end loop;
	reset role;
end $$;
