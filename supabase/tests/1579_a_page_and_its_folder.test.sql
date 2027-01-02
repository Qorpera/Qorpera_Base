-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"
create function pg_temp.pf_is(p_what text, p_got text, p_wanted text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_wanted then raise exception '%: % instead of %', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing'); end if;
end $$;
create function pg_temp.pf_company() returns uuid language sql as $$ select (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid $$;
create function pg_temp.pf_page(p_slug text, p_root text) returns uuid language plpgsql as $$
declare v_page uuid;
begin
	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, folder_root, status)
	values (pg_temp.pf_company(), p_slug, initcap(p_slug), 'products', 'studio', 'folder', p_root, 'active') returning id into v_page;
	return v_page;
end $$;
create function pg_temp.pf_lies(p_page uuid) returns text language plpgsql as $$ begin return (select page.folder_root from public.qorpera_surfaces as page where page.id = p_page); end $$;
create function pg_temp.pf_named(p_slug text) returns uuid language sql as $$ select page.id from public.qorpera_surfaces as page where page.slug = p_slug and page.profile_id = pg_temp.pf_company() $$;
create function pg_temp.pf_root(p_root text) returns text language plpgsql as $$
begin
	return 'made on ' || pg_temp.pf_lies(pg_temp.pf_page('page-' || left(md5(p_root), 8), p_root));
exception when invalid_parameter_value then return sqlerrm;
end $$;
create function pg_temp.pf_starts(p_page uuid) returns uuid language plpgsql as $$
begin
	perform set_config('request.jwt.claims', '{"role":"authenticated","sub":"85600000-0000-4000-8000-000000000001"}', true);
	return (public.qorpera_start_surface_session(p_page, 'Write it', 'Words') ->> 'id')::uuid;
end $$;
create function pg_temp.pf_stages(p_session uuid, p_ops jsonb) returns text language plpgsql as $$
begin
	perform public.qorpera_record_surface_change(p_session, 'A change', 'Words.', 'folder_patch', null, null, '{}'::uuid[], array['x.md'], null, p_ops, true);
	return 'staged';
exception when invalid_parameter_value then return sqlerrm;
end $$;
update public.qorpera_surface_settings set enabled = true where singleton;
create function pg_temp.pf_write(p_path text) returns jsonb language sql as $$ select jsonb_build_object('op', 'write_text', 'path', p_path, 'content', 'Words.') $$;

do $$
declare v_page uuid; v_session uuid; v_mission uuid; v_case text; v_no constant text := ' is for members to decide, and a change of this page goes live without their yes. Leave it out and put the whole new text in your summary';
begin
	foreach v_case in array array['QorperaOS', 'QorperaOS/vision', 'qorperaos/Skills', '/QorperaOS/vision/', 'code', 'code/acme/app/main', 'members', 'Members/somebody/private', 'bank', 'hooks/orders', 'digital-post', 'inbox', 'sales/.git', 'surfaces', 'Surfaces/'] loop
		perform pg_temp.pf_is('1: no page is made on ' || v_case, pg_temp.pf_root(v_case), format('A page cannot show the folder %s. Choose another one, such as surfaces/page-%s', v_case, left(md5(v_case), 8)));
	end loop;
	foreach v_case in array array['surfaces/brand', 'brand', 'codebook', 'sales/QorperaOS', 'sales/members'] loop
		perform pg_temp.pf_is('1: one is made on ' || v_case, pg_temp.pf_root(v_case), 'made on ' || v_case);
	end loop;
	foreach v_case in array array['members', 'bank', 'hooks', 'code', 'inbox', 'team'] loop
		perform pg_temp.pf_is('1: a page named ' || v_case, pg_temp.pf_lies(pg_temp.pf_page(v_case, v_case)), case when v_case = 'team' then 'team' else 'surfaces/' || v_case end);
	end loop;
	perform pg_temp.pf_page('two-shows', 'surfaces/trail');
	perform pg_temp.pf_page('three-shows', 'surfaces/trail-2');
	perform pg_temp.pf_is('1: one that another page shows is left to it', pg_temp.pf_lies(pg_temp.pf_page('trail', 'trail')) || ' ' || pg_temp.pf_lies(pg_temp.pf_page('surfaces', 'surfaces')), 'surfaces/trail-3 surfaces/surfaces');
	perform set_config('request.jwt.claims', '{"role":"authenticated","sub":"85600000-0000-4000-8000-000000000001"}', true);
	perform pg_temp.pf_is('1: also when a member makes it', pg_temp.pf_lies((public.qorpera_create_surface(p_company_id => pg_temp.pf_company(), p_title => 'Digital post', p_archetype => 'studio') ->> 'id')::uuid), 'surfaces/digital-post');
	v_page := pg_temp.pf_page('strategy-two', 'surfaces/two');
	begin
		update public.qorpera_surfaces set folder_root = 'QorperaOS/vision' where id = v_page;
		raise exception 'moved';
	exception when others then perform pg_temp.pf_is('1: nor is one moved there', sqlerrm, 'A page cannot show the folder QorperaOS/vision. Choose another one, such as surfaces/strategy-two'); end;

	begin
		update public.qorpera_surfaces set folder_root = 'members' where id = pg_temp.pf_named('members');
		raise exception 'moved';
	exception when others then perform pg_temp.pf_is('1: also not one of that name', sqlerrm, 'A page cannot show the folder members. Choose another one, such as surfaces/members'); end;

	v_session := pg_temp.pf_starts(v_page);
	perform pg_temp.pf_is('2: here a change goes live by itself', (select session.applies_directly::text from public.qorpera_surface_sessions as session where session.id = v_session), 'true');
	perform pg_temp.pf_is('2: its words are staged', pg_temp.pf_stages(v_session, jsonb_build_array(pg_temp.pf_write('plan.md'), pg_temp.pf_write('surfaces/two/more.md'))), 'staged');
	foreach v_case in array array['CLAUDE.md', 'notes/agents.md', 'surfaces/two/.claude/settings.json', 'code/acme/app/main/CLAUDE.md', '.mcp.json'] loop
		perform pg_temp.pf_is('2: not with ' || v_case, pg_temp.pf_stages(v_session, jsonb_build_array(pg_temp.pf_write('plan.md'), pg_temp.pf_write(v_case))), v_case || v_no);
	end loop;
	perform pg_temp.pf_is('2: nor to take one away', pg_temp.pf_stages(v_session, '[{"op":"delete","path":"CLAUDE.md"}]'), 'CLAUDE.md' || v_no);
	perform pg_temp.pf_is('2: nothing of those is kept', (select count(*)::text from public.qorpera_surface_changes as change where change.session_id = v_session), '1');
	begin
		insert into public.qorpera_surface_reconciliations(profile_id, surface_id, composition_key, base_fingerprint, selected_change_ids, status, reconciled_patch_manifest, expires_at)
		select pg_temp.pf_company(), v_page, 'two-together', 'folder-rev:0', array[change.id], 'ready', jsonb_build_array(pg_temp.pf_write('AGENTS.md')), clock_timestamp() + interval '1 hour' from public.qorpera_surface_changes as change where change.session_id = v_session;
		raise exception 'kept';
	exception when others then perform pg_temp.pf_is('3: nor when two changes are brought together', sqlerrm, 'AGENTS.md' || v_no); end;

	v_session := pg_temp.pf_starts(v_page);
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set applies_directly = false where id = v_session;
	set local session_replication_role = origin;
	perform pg_temp.pf_is('4: where a member says yes first, that is theirs to decide', pg_temp.pf_stages(v_session, jsonb_build_array(pg_temp.pf_write('CLAUDE.md'))), 'staged');
end $$;
