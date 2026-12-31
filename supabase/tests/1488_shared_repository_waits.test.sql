-- @fixture 1484_yes_is_decided_once.test.sql until "create temp table yo_seeds"

create function pg_temp.sr_binds(p_slug text, p_kind text, p_icon text, p_repository text) returns uuid language plpgsql as $$
declare v_id uuid;
begin
	perform pg_temp.yo_as('service_role');
	v_id := (public.qorpera_native_surface_propose(pg_temp.yo_company(), p_slug, p_slug, 'products', 'live_build', 'code_repo',
		p_icon => p_icon, p_kind => p_kind, p_repository_key => p_repository, p_activate_immediately => true) ->> 'id')::uuid;
	update public.qorpera_surfaces set live_head_sha = repeat('0', 40), published_head_sha = repeat('0', 40) where id = v_id;
	return v_id;
end $$;
create function pg_temp.sr_direct(p_surface uuid) returns boolean language sql as $$
	select applies_directly from public.qorpera_surfaces where id = p_surface
$$;

do $$
declare
	v_tool uuid; v_other uuid; v_site uuid; v_open uuid; v_lease uuid;
begin
	update public.qorpera_surface_settings set enabled = true where singleton;

	v_site := pg_temp.sr_binds('sr-site', 'website', 'page', 'acme/mono');
	v_tool := pg_temp.sr_binds('sr-tool', 'custom', 'star', 'Acme/Mono');
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_tool), 'a tool made in a website''s repository waits');
	v_open := pg_temp.yo_starts(v_tool, 'Shared');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'and its sessions are told so');
	perform pg_temp.yo_commits(v_open, v_lease, 'Shared');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'and do so');

	v_tool := pg_temp.sr_binds('sr-first', 'custom', 'star', 'acme/two');
	v_other := pg_temp.sr_binds('sr-second', 'dashboard', 'chart', 'acme/two');
	perform pg_temp.yo_is(pg_temp.sr_direct(v_tool) and pg_temp.sr_direct(v_other), 'two that apply directly may share a repository');
	v_open := pg_temp.yo_starts(v_tool, 'Joined');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_is(pg_temp.yo_told(v_open, v_lease), 'a tool alone applies directly');
	perform pg_temp.yo_commits(v_open, v_lease, 'Joined');
	v_site := pg_temp.sr_binds('sr-late', 'website', 'page', 'acme/two');
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_tool) and not pg_temp.sr_direct(v_other), 'both begin to wait when a website joins them');
	perform pg_temp.yo_is(not pg_temp.yo_told(v_open, v_lease), 'also for a session that is open');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_waits(v_open), 'whose work waits');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_archive_surface(v_site);
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_tool), 'and they go on waiting when it is gone');

	v_tool := pg_temp.sr_binds('sr-kind', 'custom', 'star', 'acme/three');
	v_other := pg_temp.sr_binds('sr-turns', 'dashboard', 'chart', 'acme/three');
	perform pg_temp.sr_binds('sr-turns', 'website', 'page', 'acme/three');
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_other) and not pg_temp.sr_direct(v_tool), 'one that turns into a website takes the other with it');

	v_tool := pg_temp.sr_binds('sr-moves', 'dashboard', 'chart', null);
	perform pg_temp.yo_is(pg_temp.sr_direct(v_tool), 'a dashboard with a repository of its own applies directly');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_bind_surface_repository(v_tool, 'acme/mono', 'tools/board', 'main');
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_tool), 'bound to a website''s repository it waits, also in a subfolder of its own');
	v_tool := pg_temp.sr_binds('sr-stays', 'dashboard', 'chart', 'acme/four');
	v_site := pg_temp.sr_binds('sr-comes', 'website', 'page', null);
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_bind_surface_repository(v_site, 'acme/four', 'site', 'main');
	perform pg_temp.yo_is(not pg_temp.sr_direct(v_tool), 'a website bound to its repository makes it wait');
	perform public.qorpera_archive_surface(v_site);
	perform pg_temp.yo_is(pg_temp.sr_direct(pg_temp.sr_binds('sr-after', 'custom', 'star', 'acme/five')), 'a repository of its own is never touched');

	update public.qorpera_surfaces set applies_directly = true where slug in ('sr-tool', 'sr-first', 'sr-second');
end $$;

update public.qorpera_surfaces as surface set applies_directly = false
where surface.applies_directly and surface.source_kind = 'code_repo' and surface.status <> 'archived' and exists (
	select 1 from public.qorpera_surfaces as other
	where other.profile_id = surface.profile_id and other.id <> surface.id and other.source_kind = 'code_repo'
		and lower(other.repository_key) = lower(surface.repository_key) and other.status <> 'archived' and not other.applies_directly);

do $$ begin
	perform pg_temp.yo_is((select not applies_directly from public.qorpera_surfaces where slug = 'sr-tool'),
		'the migration makes one wait that already shares with a website');
	perform pg_temp.yo_is((select bool_and(applies_directly) from public.qorpera_surfaces where slug in ('sr-first', 'sr-second', 'sr-after')),
		'and leaves those alone whose website is gone, and those that never had one');
end $$;
