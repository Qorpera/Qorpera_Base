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
	v_turn constant jsonb := pg_temp.cis_turn(pg_temp.oi_starts());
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
	perform pg_temp.oi_is('4: and on again', pg_temp.oi_switch(pg_temp.cis_dana(), true), 'ok');
	perform pg_temp.oi_is('4: they are followed', pg_temp.oi_asks(v_binding), 'follows');

	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = true where id = pg_temp.cis('shop')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.oi_is('5: where work goes live without a yes, nobody has agreed to them', pg_temp.oi_asks(v_binding, v_seen), 'nobody_said_yes');
	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = false where id = pg_temp.cis('shop')::uuid;
	update public.qorpera_surface_sessions set applies_directly = true where surface_id = pg_temp.cis('shop')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.oi_is('5: nor where it once did', pg_temp.oi_asks(v_binding, v_seen), 'nobody_said_yes');
	perform pg_temp.oi_is('5: and the page says the same', pg_temp.oi_reads(v_viewer) ->> 'rule', 'nobody_said_yes');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set applies_directly = false where surface_id = pg_temp.cis('shop')::uuid;
	update public.qorpera_surfaces set status = 'archived' where profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	perform pg_temp.oi_is('6: a repository no page shows has nobody who could see or stop them', pg_temp.oi_asks(v_binding, v_seen), 'no_page');
end $$;
