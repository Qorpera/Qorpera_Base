-- @fixture 490_folder_git_rules.test.sql until "-- A coding session writes its own worktree"
create function pg_temp.iff_saves(p_by jsonb, p_key text, p_units jsonb) returns text language sql as $$
	select string_agg(unit.value ->> 'outcome', ' ' order by unit.place) from jsonb_array_elements(pg_temp.vcommit(p_by, 'app-files-' || md5(p_key), p_units) -> 'units') with ordinality as unit(value, place)
$$;
create function pg_temp.iff_writes(p_path text) returns jsonb language sql as $$ select jsonb_build_object('op', 'write', 'path', p_path, 'file', pg_temp.stage('git-alpha')) $$;
create function pg_temp.iff_is(p_what text, p_got text, p_wanted text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_wanted then raise exception '%: % instead of %', p_what, coalesce(p_got, 'nothing'), p_wanted; end if;
end $$;

do $$
declare v_session constant jsonb := pg_temp.cv(1); v_own constant text := pg_temp.wk(1); v_other constant text := pg_temp.wk(2); v_path text; r jsonb;
begin
	perform pg_temp.iff_is('1: in its own copy of a repository a session changes the repository''s files', pg_temp.iff_saves(v_session, 'own', jsonb_build_array(
		pg_temp.iff_writes('code/acme/app/worktrees/' || v_own || '/CLAUDE.md'), pg_temp.iff_writes('code/acme/app/worktrees/' || v_own || '/AGENTS.md'), pg_temp.iff_writes('code/acme/app/worktrees/' || v_own || '/.mcp.json'),
		jsonb_build_object('op', 'mkdir', 'path', 'code/acme/app/worktrees/' || v_own || '/.claude'), pg_temp.iff_writes('code/acme/app/worktrees/' || v_own || '/.claude/settings.json'))), 'saved saved saved saved saved');
	foreach v_path in array array['code/acme/app/worktrees/' || v_other || '/CLAUDE.md', 'code/acme/app/main/CLAUDE.md'] loop
		perform pg_temp.iff_is('1: not in ' || v_path, pg_temp.iff_saves(v_session, 'not-' || v_path, jsonb_build_array(pg_temp.iff_writes(v_path))), 'refused');
	end loop;
	perform pg_temp.iff_is('2: nor beside the copies, where another file may stand', pg_temp.iff_saves(v_session, 'beside', jsonb_build_array(
		pg_temp.iff_writes('code/acme/app/CLAUDE.md'), pg_temp.iff_writes('code/acme/CLAUDE.md'), pg_temp.iff_writes('code/CLAUDE.md'), pg_temp.iff_writes('code/acme/app/plain.md'))), 'denied denied denied saved');

	r := pg_temp.commit('{"kind":"platform"}', 'iff-lays-out', (select jsonb_agg(jsonb_build_object('op', 'mkdir', 'path', made.path) order by made.place) from unnest(array['code/company', 'code/company/desk', 'code/company/desk/worktrees', 'code/company/desk/worktrees/' || v_own,
		'code/nobody', 'code/nobody/knows', 'code/nobody/knows/worktrees', 'apps', 'apps/shop', 'surfaces', 'surfaces/strategy']) with ordinality as made(path, place)));
	for i in 1 .. 11 loop perform pg_temp.expect(r, i, 'saved'); end loop;
	perform pg_temp.iff_is('3: in a folder laid out like a repository only its own place is open, as in one', pg_temp.iff_saves(v_session, 'looks', jsonb_build_array(
		pg_temp.iff_writes('code/nobody/knows/worktrees/CLAUDE.md'), pg_temp.iff_writes('code/nobody/knows/CLAUDE.md'), jsonb_build_object('op', 'mkdir', 'path', 'code/nobody/knows/worktrees/' || v_other),
		jsonb_build_object('op', 'mkdir', 'path', 'code/nobody/knows/worktrees/' || v_own), pg_temp.iff_writes('code/nobody/knows/worktrees/' || v_own || '/CLAUDE.md'))), 'refused denied refused saved saved');
	perform pg_temp.iff_is('4: what a git checkout in company/desk brings is saved but for such a file', pg_temp.iff_saves(v_session, 'desk', jsonb_build_array(
		pg_temp.iff_writes('code/company/desk/worktrees/' || v_own || '/NOTES.md'), pg_temp.iff_writes('code/company/desk/worktrees/' || v_own || '/CLAUDE.md'), pg_temp.iff_writes('code/company/desk/worktrees/' || v_own || '/plan.md'))), 'saved denied saved');
	perform pg_temp.iff_is('5: an app in a folder keeps its own', pg_temp.iff_saves(v_session, 'folders', jsonb_build_array(
		pg_temp.iff_writes('apps/shop/AGENTS.md'), pg_temp.iff_writes('surfaces/strategy/CLAUDE.md'), pg_temp.iff_writes('apps/AGENTS.md'), pg_temp.iff_writes('surfaces/CLAUDE.md'))), 'saved saved denied denied');
end $$;
