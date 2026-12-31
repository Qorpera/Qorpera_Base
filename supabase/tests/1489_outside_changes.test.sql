-- @fixture 1488_shared_repository_waits.test.sql until "create function pg_temp.sr_direct"

create function pg_temp.oc_lands(p_title text, p_before text, p_after text, p_more jsonb default '{}') returns integer language sql as $$
	select public.qorpera_code_change_append((select environment_id from public.qorpera_company_cofounders
		where profile_id = pg_temp.yo_company()), 'acme', 'mono', jsonb_build_object('kind', 'landing', 'state', 'landed',
		'title', p_title, 'main_before', p_before, 'main_after', p_after, 'worker_id', extensions.gen_random_uuid(), 'sequence', 1) || p_more)
$$;
create function pg_temp.oc_shown(p_surface uuid) returns jsonb language plpgsql as $$
begin
	perform pg_temp.yo_as('authenticated');
	return public.qorpera_get_surface_workspace(p_surface) #> '{surface,outsideChanges}';
end $$;
create function pg_temp.oc_approves(p_surface uuid, p_title text) returns void language plpgsql as $$
declare v_open uuid := pg_temp.yo_starts(p_surface, p_title); v_lease uuid := pg_temp.yo_runs(v_open); v_change uuid;
begin
	v_change := pg_temp.yo_commits(v_open, v_lease, p_title);
	perform pg_temp.yo_ends(v_open, v_lease);
	perform pg_temp.yo_as('authenticated');
	perform public.qorpera_approve_surface_change(v_change, false);
	perform pg_temp.yo_live_after_landing(p_surface, v_open);
end $$;

do $$
declare
	v_site uuid; v_tool uuid; v_n integer; v_shown jsonb; v_head text;
	v_sha constant text[] := array[repeat('a', 40), repeat('b', 40), repeat('c', 40), repeat('d', 40), repeat('e', 40), repeat('f', 40)];
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	insert into public.qorpera_code_repositories(environment_id, profile_id, owner, name)
	select environment_id, profile_id, 'acme', 'mono' from public.qorpera_company_cofounders where profile_id = pg_temp.yo_company();
	v_site := pg_temp.sr_binds('oc-site', 'website', 'page', 'acme/mono');
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = 'null', 'a website with nothing from outside says nothing');

	perform pg_temp.oc_lands('Imported', null, v_sha[1], '{"kind":"import","worker_id":null,"sequence":null}');
	perform pg_temp.oc_lands('Plain fix', v_sha[1], v_sha[2]);
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = '{"count":1,"titles":["Plain fix"]}', 'a plain coding session''s landing is shown');
	perform pg_temp.oc_approves(v_site, 'Approved words');
	select title, main_after into v_shown, v_head from (select to_jsonb(title) as title, main_after from public.qorpera_code_changes
		where owner = 'acme' and name = 'mono' order by n desc limit 1) as newest;
	perform pg_temp.yo_is(v_shown = '"Approved words"', 'what a member approved is recorded under its title: ' || v_shown::text);
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = '{"count":1,"titles":["Plain fix"]}', 'and is not shown as coming from outside');

	update public.qorpera_surfaces set published_head_sha = v_head where id = v_site;
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = 'null', 'once published nothing is left to show');
	update public.qorpera_surfaces set published_head_sha = v_sha[1] where id = v_site;
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) ->> 'count' = '1', 'an earlier published version shows it again');
	update public.qorpera_surfaces set published_head_sha = v_head where id = v_site;

	v_n := pg_temp.oc_lands('Undone', v_head, v_sha[3], '{"state":"reverted","reverted_by":99}');
	perform pg_temp.oc_lands('Undo it', v_sha[3], v_sha[4], jsonb_build_object('kind', 'undo', 'undoes', array[v_n], 'worker_id', null, 'sequence', null));
	perform pg_temp.oc_lands('Refused', null, null, '{"state":"conflict","refusal":{"code":"X"}}');
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = 'null', 'what was undone since, its undo and what never went in are not shown');
	perform pg_temp.oc_lands('Undo old', v_sha[4], v_sha[5], '{"kind":"undo","undoes":[2],"worker_id":null,"sequence":null}');
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = '{"count":1,"titles":["Undo old"]}', 'an undo of something published is');
	for v_n in 1..6 loop
		perform pg_temp.oc_lands('Many ' || v_n, v_sha[5], v_sha[6]);
	end loop;
	perform pg_temp.yo_is(pg_temp.oc_shown(v_site) = '{"count":7,"titles":["Many 6","Many 5","Many 4","Many 3","Many 2"]}',
		'many are counted, and the five newest named: ' || pg_temp.oc_shown(v_site)::text);

	v_tool := pg_temp.sr_binds('oc-tool', 'custom', 'star', 'acme/own');
	perform pg_temp.yo_is(pg_temp.oc_shown(v_tool) = 'null', 'an Interface that applies directly asks for no yes and shows none');
end $$;
