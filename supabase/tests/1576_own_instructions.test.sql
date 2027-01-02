-- @fixture 1480_what_must_be_true.test.sql until "savepoint tp_tools;"
create function pg_temp.oi_starts() returns uuid language sql as $$
	select (pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_start_surface_session(%L, ''Please add a form'', ''Add a form'')', pg_temp.cis('shop'))) ->> 'id')::uuid
$$;
create function pg_temp.oi_asks(p_binding jsonb, p_seen jsonb default null) returns text language plpgsql as $$
begin
	return pg_temp.cis_service(format('select public.qorpera_coding_own_instructions(%L, %L)', p_binding, p_seen)) ->> 'rule';
exception when others then return sqlerrm;
end $$;
create function pg_temp.oi_reads(p_user uuid) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_own_instructions(%L)', pg_temp.cis('shop')))
$$;
create function pg_temp.oi_switch(p_user uuid, p_follows boolean) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_follow_own_instructions(%L, %L)', pg_temp.cis('shop'), p_follows))
$$;
create function pg_temp.oi_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;

do $$
declare
	v_session constant uuid := pg_temp.oi_starts();
	v_turn constant jsonb := pg_temp.cis_turn(v_session);
	v_binding constant jsonb := v_turn - array['worker', 'surfaceLease'];
	v_base constant text := repeat('b', 40);
	v_seen constant jsonb := jsonb_build_object('baseSha', v_base, 'files', jsonb_build_array('CLAUDE.md', 'docs/style.md'));
	v jsonb; v_viewer constant uuid := '15760000-0000-4000-8000-000000000001'; v_stranger constant uuid := '15760000-0000-4000-8000-000000000002';
begin
	insert into auth.users(id, email) values (v_viewer, 'viewer-1576@example.test'), (v_stranger, 'stranger-1576@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_viewer, 'viewer-1576@example.test', 'Vera', 'viewer');

	perform pg_temp.oi_is('1: a session on an app whose changes need a yes follows its instructions', pg_temp.oi_asks(v_binding), 'follows');
	perform pg_temp.oi_is('1: asking writes nothing down', (select count(*)::text from public.qorpera_own_instructions), '0');
	perform pg_temp.oi_is('2: nothing is read before its work has a commit to begin from', pg_temp.oi_asks(v_binding, v_seen || '{"baseSha": null}'), 'What was read of a repository''s own instructions is invalid');
	update public.qorpera_coding_sessions set base_sha = v_base where worker_id = (v_turn ->> 'worker')::uuid;
	perform pg_temp.oi_is('2: what it found is written down', pg_temp.oi_asks(v_binding, v_seen), 'follows');
	v := pg_temp.oi_reads(v_viewer);
	perform pg_temp.base_assert(v ->> 'rule' = 'follows' and v -> 'files' = '["CLAUDE.md", "docs/style.md"]' and v ->> 'baseSha' = v_base and v ->> 'seenAt' is not null and v ->> 'changedBy' is null,
		'2: and every member sees it on the app''s page: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_member_error(v_stranger, format('select public.qorpera_read_own_instructions(%L)', pg_temp.cis('shop'))) like '%membership required%', '2: and nobody else');

	perform pg_temp.oi_is('3: another commit than the one its work began from is refused', pg_temp.oi_asks(v_binding, v_seen || jsonb_build_object('baseSha', repeat('e', 40))), 'What was read of a repository''s own instructions is invalid');
	perform pg_temp.oi_is('3: so are words in place of names', pg_temp.oi_asks(v_binding, v_seen || jsonb_build_object('files', jsonb_build_array(E'a\nb'))), 'What was read of a repository''s own instructions is invalid');
	perform pg_temp.oi_is('3: and more than forty', pg_temp.oi_asks(v_binding, v_seen || jsonb_build_object('files', (select jsonb_agg('f' || n) from generate_series(1, 41) as n))), 'What was read of a repository''s own instructions is invalid');

	perform pg_temp.base_assert(pg_temp.oi_switch(v_viewer, false) like '%Editor membership required%', '4: a viewer changes nothing');
	perform pg_temp.oi_is('4: a member switches them off', pg_temp.oi_switch(pg_temp.cis_dana(), false), 'ok');
	perform pg_temp.oi_is('4: and no session follows them from then on', pg_temp.oi_asks(v_binding, v_seen || '{"files": ["AGENTS.md"]}'), 'switched_off');
	v := pg_temp.oi_reads(pg_temp.cis_dana());
	perform pg_temp.base_assert(v ->> 'rule' = 'switched_off' and v -> 'files' = '["CLAUDE.md", "docs/style.md"]' and v ->> 'changedBy' is not null and v ->> 'changedAt' is not null,
		'4: the page says so, and who did it, and keeps what was found: ' || v::text);
	update public.qorpera_profile_members set role = 'contributor' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.base_assert(pg_temp.oi_switch(pg_temp.cis_dana(), true) like '%Only an owner or an admin switches them on again%', '4: on again is an owner''s or an admin''s');
	perform pg_temp.oi_is('4: off is any member''s', pg_temp.oi_switch(pg_temp.cis_dana(), false), 'ok');
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.oi_is('4: and on again', pg_temp.oi_switch(pg_temp.cis_dana(), true), 'ok');
	perform pg_temp.oi_is('4: they are followed', pg_temp.oi_asks(v_binding), 'follows');

	v := pg_temp.oi_reads(v_viewer);
	perform pg_temp.base_assert(v -> 'fromGitHub' = 'false' and v -> 'sharedWith' = '[]', '5: the page hears that it is alone with its repository, and that nothing comes from GitHub: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_surfaces set repository_key = (select shop.repository_key || '/parts/portal' from public.qorpera_surfaces as shop where shop.id = pg_temp.cis('shop')::uuid), source_kind = 'code_repo'
	where id = pg_temp.cis('portal')::uuid;
	insert into public.qorpera_github_autosyncs(profile_id, environment_id, owner, name, github_repo, state)
	select pg_temp.clp_company(), pg_temp.cwf_environment(), split_part(shop.repository_key, '/', 1), split_part(shop.repository_key, '/', 2), 'Two-Wheels/shop', 'on' from public.qorpera_surfaces as shop where shop.id = pg_temp.cis('shop')::uuid;
	set local session_replication_role = origin;
	v := pg_temp.oi_reads(v_viewer);
	perform pg_temp.base_assert(v -> 'fromGitHub' = 'true' and v -> 'sharedWith' = (select jsonb_build_array(portal.title) from public.qorpera_surfaces as portal where portal.id = pg_temp.cis('portal')::uuid) and v ->> 'rule' = 'follows',
		'5: and which other app shares it, and that GitHub decides along, where they are still followed: ' || v::text);

	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = true where id = pg_temp.cis('portal')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.oi_is('6: where work goes live without a yes, nobody has agreed to them, also beside it', pg_temp.oi_asks(v_binding, v_seen), 'nobody_said_yes');
	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = false where id = pg_temp.cis('portal')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.oi_is('6: where it never did, they are followed', pg_temp.oi_asks(v_binding), 'follows');

	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
	values (pg_temp.clp_company(), pg_temp.cis('shop')::uuid, v_session, 1, 'Asked', 'git_range', 'merged', repeat('8', 40));
	perform pg_temp.oi_is('7: what goes live on a yes changes nothing', pg_temp.oi_asks(v_binding), 'follows');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set applies_directly = true where id = v_session;
	set local session_replication_role = origin;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
	values (pg_temp.clp_company(), pg_temp.cis('shop')::uuid, v_session, 2, 'Unasked', 'git_range', 'staged', repeat('9', 40));
	perform pg_temp.oi_is('7: nor does work that is not live', pg_temp.oi_asks(v_binding), 'follows');
	update public.qorpera_surface_changes set status = 'merged', resolved_at = clock_timestamp() where session_id = v_session and seq = 2;
	perform pg_temp.oi_is('7: once it went live without a yes, they are not followed', pg_temp.oi_asks(v_binding, v_seen), 'nobody_said_yes');
	perform pg_temp.oi_is('7: and the page says the same', pg_temp.oi_reads(v_viewer) ->> 'rule', 'nobody_said_yes');
	set local session_replication_role = replica;
	delete from public.qorpera_surface_changes where session_id = v_session;
	update public.qorpera_surface_sessions set applies_directly = false where id = v_session;
	set local session_replication_role = origin;
	perform pg_temp.oi_is('7: also when nothing of that work is left', pg_temp.oi_asks(v_binding, v_seen), 'nobody_said_yes');

	update public.qorpera_own_instructions set landed_unasked_at = null;
	set local session_replication_role = replica;
	update public.qorpera_surfaces set status = 'archived' where profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	perform pg_temp.oi_is('8: a repository no page shows has nobody who could see or stop them', pg_temp.oi_asks(v_binding, v_seen), 'no_page');
end $$;
