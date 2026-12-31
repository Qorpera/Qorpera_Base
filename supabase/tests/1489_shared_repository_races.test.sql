insert into auth.users(id, email) values ('14890000-0000-4000-8000-00000000000a', 'race-1489@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id) values ('14890000-0000-4000-8000-000000000001', 'Shared company', '14890000-0000-4000-8000-00000000000a');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values ('14890000-0000-4000-8000-000000000001', '14890000-0000-4000-8000-00000000000a', 'race-1489@example.test', 'Ann', 'owner');
insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, surface_kind, status, icon, source_kind, repository_key)
select id::uuid, '14890000-0000-4000-8000-000000000001', slug, slug, 'products', 'live_build', kind, 'active', icon, 'code_repo', 'surfaces/' || slug
from (values ('14890000-0000-4000-8000-000000000011', 'race-site', 'website', 'page'), ('14890000-0000-4000-8000-000000000012', 'race-board', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000013', 'race-late-site', 'website', 'page'), ('14890000-0000-4000-8000-000000000014', 'race-first-board', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000015', 'race-swap-a', 'dashboard', 'chart'), ('14890000-0000-4000-8000-000000000016', 'race-swap-b', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000017', 'race-lands-a', 'dashboard', 'chart'), ('14890000-0000-4000-8000-000000000018', 'race-joins', 'website', 'page'),
	('14890000-0000-4000-8000-000000000019', 'race-lands-b', 'dashboard', 'chart'), ('14890000-0000-4000-8000-000000000020', 'race-lands-c', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000021', 'race-connects', 'website', 'page'), ('14890000-0000-4000-8000-000000000022', 'race-moves', 'dashboard', 'chart')) as made(id, slug, kind, icon);

insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id)
values ('14890000-0000-4000-8000-000000000002', '14890000-0000-4000-8000-000000000001', 'Environment', 1, '14890000-0000-4000-8000-00000000000a');
insert into public.qorpera_code_repositories(environment_id, profile_id, owner, name, last_change, last_main, imported_from)
select '14890000-0000-4000-8000-000000000002', '14890000-0000-4000-8000-000000000001', 'race', name, 1, repeat('b', 40),
	jsonb_build_object('kind', 'github', 'repository', 'race/' || name, 'branch', 'main')
from unnest(array['five', 'six', 'seven']) as name;
update public.qorpera_surfaces set repository_key = 'race/' || case slug when 'race-lands-a' then 'five'
	when 'race-lands-b' then 'six' else 'seven' end
where slug like 'race-lands-%' and profile_id = '14890000-0000-4000-8000-000000000001';
update public.qorpera_surface_settings set enabled = true;
select dblink_connect(name, 'dbname=' || current_database()) from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
select set_config('qorpera_test.' || name || '_pid', (select pid::text from dblink(name, 'select pg_backend_pid()') as b(pid integer)), false)
from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
select dblink_exec(name, 'set lock_timeout = ''20s''') from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
select dblink_exec(name, 'set request.jwt.claims = ''{"role":"authenticated","sub":"14890000-0000-4000-8000-00000000000a"}''')
from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null

create function pg_temp.race_bind(p_surface uuid, p_repository text) returns text language sql as $$
	select format('select public.qorpera_bind_surface_repository(%L, %L, null, %L)::text', p_surface, p_repository, 'main')
$$;
create function pg_temp.race_direct(p_surface uuid) returns boolean language sql as $$
	select applies_directly from public.qorpera_surfaces where id = p_surface
$$;
create function pg_temp.race_together(p_first uuid, p_second uuid, p_repository text) returns void language plpgsql as $$
declare v_waits boolean := false; v_free boolean; v_answer text;
begin
	perform dblink_exec('race_hold', 'begin');
	perform * from dblink('race_hold', pg_temp.race_bind(p_first, p_repository)) as bound(answer text);
	perform dblink_send_query('race_act', pg_temp.race_bind(p_second, p_repository));
	for attempt in 1..400 loop
		v_waits := current_setting('qorpera_test.race_hold_pid')::integer
			= any(pg_blocking_pids(current_setting('qorpera_test.race_act_pid')::integer));
		exit when v_waits or dblink_is_busy('race_act') = 0;
		perform pg_sleep(0.025);
	end loop;
	if not v_waits then raise exception 'shared_repository_races: the second bind did not wait for the first'; end if;
	select found.id is not null into v_free from (select 1) as one left join dblink('race_look', format(
		'select id::text from public.qorpera_surfaces where id = %L for update skip locked', p_second)) as found(id text) on true;
	if not v_free then raise exception 'shared_repository_races: the second bind holds its Interface while it waits'; end if;
	perform dblink_exec('race_hold', 'commit');
	select answer into strict v_answer from dblink_get_result('race_act') as call(answer text);
	perform * from dblink_get_result('race_act') as call(answer text);
end $$;

select pg_temp.race_together('14890000-0000-4000-8000-000000000011', '14890000-0000-4000-8000-000000000012', 'race/one') \g /dev/null
select pg_temp.race_together('14890000-0000-4000-8000-000000000014', '14890000-0000-4000-8000-000000000013', 'race/two') \g /dev/null
do $$ begin
	if pg_temp.race_direct('14890000-0000-4000-8000-000000000012') then raise exception 'shared_repository_races: a dashboard bound second applies directly'; end if;
	if pg_temp.race_direct('14890000-0000-4000-8000-000000000014') then raise exception 'shared_repository_races: a dashboard bound first applies directly'; end if;
end $$;

select pg_temp.race_together('14890000-0000-4000-8000-000000000015', '14890000-0000-4000-8000-000000000016', 'race/three') \g /dev/null
do $$ declare v_waits boolean := false; v_answer text; begin
	perform dblink_exec('race_hold', 'begin');
	perform * from dblink('race_hold', pg_temp.race_bind('14890000-0000-4000-8000-000000000015', 'race/four')) as bound(answer text);
	perform dblink_send_query('race_act', format('select public.qorpera_set_surface_figure(%L, %L)::text', '14890000-0000-4000-8000-000000000016', 'lighthouse'));
	for attempt in 1..400 loop
		v_waits := current_setting('qorpera_test.race_hold_pid')::integer
			= any(pg_blocking_pids(current_setting('qorpera_test.race_act_pid')::integer));
		exit when v_waits or dblink_is_busy('race_act') = 0;
		perform pg_sleep(0.025);
	end loop;
	if not v_waits then raise exception 'shared_repository_races: a figure did not wait for the repository'; end if;
	perform * from dblink('race_hold', 'update public.qorpera_surfaces set updated_at = now() where id = ''14890000-0000-4000-8000-000000000016'' returning id::text') as touched(id text);
	perform dblink_exec('race_hold', 'commit');
	select answer into strict v_answer from dblink_get_result('race_act') as call(answer text);
	perform * from dblink_get_result('race_act') as call(answer text);
end $$;

create function pg_temp.race_waits(p_conn text default 'race_act', p_by text default 'race_hold') returns boolean language plpgsql as $$ begin
	for attempt in 1..400 loop
		if current_setting('qorpera_test.' || p_by || '_pid')::integer
			= any(pg_blocking_pids(current_setting('qorpera_test.' || p_conn || '_pid')::integer)) then return true; end if;
		exit when dblink_is_busy(p_conn) = 0;
		perform pg_sleep(0.025);
	end loop;
	return false;
end $$;
create function pg_temp.race_joins_a_landing(p_dashboard uuid, p_name text, p_call text) returns void language plpgsql as $$
declare v_answer text;
begin
	perform dblink_exec('race_hold', 'begin');
	perform * from dblink('race_hold', format('select id::text from public.qorpera_surfaces where id = %L for update', p_dashboard)) as held(id text);
	perform dblink_send_query('race_act', p_call);
	if not pg_temp.race_waits() then
		select answer into v_answer from dblink_get_result('race_act') as call(answer text);
		raise exception 'shared_repository_races: % did not wait for the landing: %', p_name, v_answer; end if;
	perform * from dblink('race_hold', format('select name from public.qorpera_code_repositories where profile_id = %L and name = %L for update',
		'14890000-0000-4000-8000-000000000001', p_name)) as held(name text);
	perform dblink_exec('race_hold', 'commit');
	select answer into strict v_answer from dblink_get_result('race_act') as call(answer text);
	perform * from dblink_get_result('race_act') as call(answer text);
	if pg_temp.race_direct(p_dashboard) then raise exception 'shared_repository_races: % applies directly after a website joined', p_name; end if;
end $$;
select pg_temp.race_joins_a_landing('14890000-0000-4000-8000-000000000017', 'five', pg_temp.race_bind('14890000-0000-4000-8000-000000000018', 'race/five')) \g /dev/null
select pg_temp.race_joins_a_landing('14890000-0000-4000-8000-000000000019', 'six', format('select public.qorpera_propose_surface(%L, %L, %L, %L, %L, %L, p_icon => %L, '
	'p_kind => %L, p_repository_key => %L, p_activate_immediately => true)::text', '14890000-0000-4000-8000-000000000001', 'race-proposed', 'Proposed', 'products',
	'live_build', 'code_repo', 'page', 'website', 'race/six')) \g /dev/null
select pg_temp.race_joins_a_landing('14890000-0000-4000-8000-000000000020', 'seven', format('select public.qorpera_connect_surface_website(%L, %L, %L, %L, %L, %L, %L, %L)::text',
	surface.id, public.qorpera_surface_publish_snapshot(surface) || jsonb_build_object('externalHostProvider', surface.external_host_provider,
		'autoPublish', surface.auto_publish), 'race/seven', 'race/seven', 'main', 'https://race-1489.example.test', 'vercel', 'github_push'))
from public.qorpera_surfaces as surface where surface.id = '14890000-0000-4000-8000-000000000021' \g /dev/null

do $$ declare v_answer text; v_free boolean[]; begin
	perform dblink_exec('race_hold', 'begin');
	perform * from dblink('race_hold', pg_temp.race_bind('14890000-0000-4000-8000-000000000022', 'race/moved')) as bound(answer text);
	perform dblink_exec('race_act', 'begin');
	perform dblink_send_query('race_act', format('select public.qorpera_set_surface_figure(%L, %L)::text', '14890000-0000-4000-8000-000000000022', 'lighthouse'));
	if not pg_temp.race_waits() then raise exception 'shared_repository_races: a figure did not wait for its Interface to move'; end if;
	perform dblink_exec('race_hold', 'commit');
	select answer into strict v_answer from dblink_get_result('race_act') as call(answer text);
	perform * from dblink_get_result('race_act') as call(answer text);
	select array_agg(free order by key) into v_free from unnest(array['race/moved', 'surfaces/race-moves']) as key cross join lateral
		dblink('race_look', format('select pg_try_advisory_xact_lock(hashtextextended(%L, 0))',
			'14890000-0000-4000-8000-000000000001:surface-repo:' || key)) as tried(free boolean);
	perform dblink_exec('race_act', 'commit');
	if v_free is distinct from array[false, true] then
		raise exception 'shared_repository_races: a figure holds the lock of the repository its Interface left: %', v_free; end if;
end $$;

do $$ declare v_state text; v_message text; begin
	perform dblink_exec('race_hold', 'begin');
	perform * from dblink('race_hold', pg_temp.race_bind('14890000-0000-4000-8000-000000000022', 'race/farther')) as bound(answer text);
	perform dblink_exec('race_look', 'begin');
	perform dblink_send_query('race_look', format('select pg_advisory_xact_lock(hashtextextended(%L, 0))::text',
		'14890000-0000-4000-8000-000000000001:surface-repo:race/farther'));
	perform dblink_send_query('race_act', format('select public.qorpera_set_surface_figure(%L, %L)::text', '14890000-0000-4000-8000-000000000022', 'compass'));
	if not pg_temp.race_waits('race_look') or not pg_temp.race_waits() then
		raise exception 'shared_repository_races: the figure or the next move did not wait'; end if;
	perform dblink_exec('race_hold', 'commit');
	perform * from dblink_get_result('race_look') as call(answer text);
	perform * from dblink_get_result('race_look') as call(answer text);
	if not pg_temp.race_waits('race_act', 'race_look') then
		raise exception 'shared_repository_races: the figure did not follow its Interface'; end if;
	perform * from dblink('race_look', pg_temp.race_bind('14890000-0000-4000-8000-000000000022', 'race/last')) as bound(answer text);
	perform dblink_exec('race_look', 'commit');
	begin
		perform * from dblink_get_result('race_act') as call(answer text);
	exception when others then
		get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
	end;
	perform * from dblink_get_result('race_act') as call(answer text);
	if v_state is distinct from '55000' or v_message is distinct from 'This Interface has just moved to another repository. Try again.' then
		raise exception 'shared_repository_races: an Interface that moves twice answers % %', v_state, v_message; end if;
end $$;

select dblink_disconnect(name) from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
update public.qorpera_surface_settings set enabled = false;
delete from public.qorpera_surfaces where profile_id = '14890000-0000-4000-8000-000000000001';
delete from public.qorpera_code_repositories where profile_id = '14890000-0000-4000-8000-000000000001';
delete from public.qorpera_profiles where id = '14890000-0000-4000-8000-000000000001';
delete from auth.users where id = '14890000-0000-4000-8000-00000000000a';
