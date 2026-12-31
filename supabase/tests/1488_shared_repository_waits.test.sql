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
	v_tool uuid; v_other uuid; v_site uuid; v_open uuid; v_lease uuid; v_change uuid; v_first uuid; v_base uuid; v_repair uuid;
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

	v_tool := pg_temp.sr_binds('sr-lands', 'dashboard', 'chart', 'acme/six');
	v_open := pg_temp.yo_starts(v_tool, 'Lands');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_commits(v_open, v_lease, 'Lands');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(pg_temp.yo_publishes(v_open), 'a dashboard''s landing is queued to be published');
	perform pg_temp.sr_binds('sr-while', 'website', 'page', 'acme/six');
	perform pg_temp.yo_is(not pg_temp.yo_live_after_landing(v_tool, v_open), 'and is not, once a website has joined its repository');

	v_tool := pg_temp.sr_binds('sr-overlaps', 'dashboard', 'chart', 'acme/seven');
	v_open := pg_temp.yo_starts(v_tool, 'Clashes');
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Clashes');
	perform pg_temp.yo_ends(v_open, v_lease);
	v_other := pg_temp.yo_conflicts(v_tool, v_open, v_change);
	perform pg_temp.yo_is((select not auto_publish_after from public.qorpera_surface_reconciliations where id = v_other),
		'a reconciliation keeps no promise to publish a dashboard');
	perform public.qorpera_record_surface_change((select session_id from public.qorpera_surface_reconciliations where id = v_other),
		'Reconciled', 'Reconciled', 'git_range', repeat('0', 40), repeat('7', 40), '{}'::uuid[], array['index.html'], null, null, true);
	perform pg_temp.yo_is(exists (select 1 from public.qorpera_surface_jobs where session_id = v_open and status = 'queued'
		and payload ? 'reconciliationId' and payload @> '{"autoPublish":true}'), 'a reconciled landing queued before carries the old answer');
	perform pg_temp.sr_binds('sr-meanwhile', 'website', 'page', 'acme/seven');
	perform pg_temp.yo_is(not pg_temp.yo_live_after_landing(v_tool, v_open), 'nor after a silent reconciliation');

	v_tool := pg_temp.sr_binds('sr-again', 'dashboard', 'chart', 'acme/ten');
	v_open := pg_temp.yo_starts(v_tool, 'Again');
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Again');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_reconciles(v_tool, v_open, v_change);
	update public.qorpera_surface_jobs set payload = payload - 'reconciliationId', created_at = now() - interval '1 hour'
	where session_id = v_open and status = 'queued' and payload @> '{"directApply":true}';
	perform pg_temp.yo_conflicts(v_tool, v_open, v_change);
	perform pg_temp.yo_is(exists (select 1 from public.qorpera_surface_jobs where session_id = v_open and status = 'queued'
		and payload @> '{"autoPublish":true}' and payload ? 'reconciliationId' and not payload ? 'directApply'),
		'a landing that finds its reconciliation ready is queued again');
	perform pg_temp.sr_binds('sr-too-late', 'website', 'page', 'acme/ten');
	perform pg_temp.yo_is(not pg_temp.yo_live_after_landing(v_tool, v_open), 'and is not published once a website has joined');

	v_tool := pg_temp.sr_binds('sr-omits', 'dashboard', 'chart', 'acme/eleven');
	v_first := pg_temp.yo_starts(v_tool, 'Base');
	v_lease := pg_temp.yo_runs(v_first);
	v_base := pg_temp.yo_commits(v_first, v_lease, 'Base');
	perform pg_temp.yo_ends(v_first, v_lease);
	v_repair := pg_temp.yo_conflicts(v_tool, v_first, v_base);
	v_open := pg_temp.yo_starts(v_tool, 'Omits');
	update public.qorpera_surface_sessions set preview_base_change_ids = array[v_base] where id = v_open;
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Omits');
	perform pg_temp.yo_ends(v_open, v_lease);
	v_other := pg_temp.yo_conflicts(v_tool, v_open, v_change);
	perform public.qorpera_record_surface_change((select session_id from public.qorpera_surface_reconciliations where id = v_repair),
		'Base again', 'Base again', 'git_range', repeat('0', 40), repeat('6', 40), '{}'::uuid[], array['index.html'], null, null, true);
	perform pg_temp.yo_is(pg_temp.yo_live_after_landing(v_tool, v_first), 'the base of a change lands by itself');
	perform pg_temp.sr_binds('sr-joins', 'website', 'page', 'acme/eleven');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_set_surface_auto_publish(v_tool, true);
	perform pg_temp.yo_as('service_role');
	perform public.qorpera_record_surface_change((select session_id from public.qorpera_surface_reconciliations where id = v_other),
		'Without its base', 'Without its base', 'git_range', repeat('0', 40), repeat('8', 40), '{}'::uuid[], array['index.html'], null, null, true);
	perform pg_temp.yo_is(exists (select 1 from public.qorpera_surface_jobs where session_id = v_open and status = 'queued'
		and payload @> '{"autoPublish":true}' and not payload ? 'reconciliationId' and not payload ? 'directApply'),
		'a landing without its omitted base carries the switch and says nothing of where it came from');
	perform pg_temp.yo_is(not pg_temp.yo_live_after_landing(v_tool, v_open), 'and is not published, for nobody said yes to it');

	v_tool := pg_temp.sr_binds('sr-alone', 'dashboard', 'chart', 'acme/eight');
	v_open := pg_temp.yo_starts(v_tool, 'Alone');
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Alone');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_reconciles(v_tool, v_open, v_change);
	perform pg_temp.yo_is(pg_temp.yo_live_after_landing(v_tool, v_open), 'one alone in its repository is still published after both');
	update public.qorpera_surfaces set publish_target = 'github_pr' where id = v_tool;
	v_open := pg_temp.yo_starts(v_tool, 'To GitHub');
	v_lease := pg_temp.yo_runs(v_open);
	perform pg_temp.yo_commits(v_open, v_lease, 'To GitHub');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_is(not pg_temp.yo_live_after_landing(v_tool, v_open), 'and one that publishes to GitHub waits for a publish');
	v_site := pg_temp.sr_binds('sr-switch', 'website', 'page', 'acme/nine');
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_set_surface_auto_publish(v_site, true);
	v_open := pg_temp.yo_starts(v_site, 'Switched');
	v_lease := pg_temp.yo_runs(v_open);
	v_change := pg_temp.yo_commits(v_open, v_lease, 'Switched');
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_approve_surface_change(v_change, false);
	perform pg_temp.yo_reconciles(v_site, v_open, v_change);
	perform pg_temp.yo_is(pg_temp.yo_live_after_landing(v_site, v_open), 'and so is what was approved on a website with auto-publish on');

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
	update public.qorpera_surfaces set repository_key = 'Acme/Mono/' where slug = 'sr-alone';
	perform pg_temp.yo_is((select not applies_directly from public.qorpera_surfaces where slug = 'sr-alone'),
		'the same repository is known however its name is written');
	perform pg_temp.yo_is(pg_temp.sr_direct(pg_temp.sr_binds('sr-after', 'custom', 'star', 'acme/five')), 'a repository of its own is never touched');

	update public.qorpera_surfaces set applies_directly = true where slug in ('sr-tool', 'sr-first', 'sr-second');
end $$;

update public.qorpera_surfaces as surface set applies_directly = false
where surface.applies_directly and surface.source_kind = 'code_repo' and surface.status <> 'archived' and exists (
	select 1 from public.qorpera_surfaces as other
	where other.profile_id = surface.profile_id and other.id <> surface.id and other.source_kind = 'code_repo'
		and public.qorpera_surface_repository_of(other.repository_key) = public.qorpera_surface_repository_of(surface.repository_key)
		and other.status <> 'archived' and not other.applies_directly);

do $$ begin
	perform pg_temp.yo_is((select not applies_directly from public.qorpera_surfaces where slug = 'sr-tool'),
		'the migration makes one wait that already shares with a website');
	perform pg_temp.yo_is((select bool_and(applies_directly) from public.qorpera_surfaces where slug in ('sr-first', 'sr-second', 'sr-after')),
		'and leaves those alone whose website is gone, and those that never had one');
end $$;
