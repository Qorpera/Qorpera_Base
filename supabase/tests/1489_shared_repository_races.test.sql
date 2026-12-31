insert into auth.users(id, email) values ('14890000-0000-4000-8000-00000000000a', 'race-1489@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id) values ('14890000-0000-4000-8000-000000000001', 'Shared company', '14890000-0000-4000-8000-00000000000a');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values ('14890000-0000-4000-8000-000000000001', '14890000-0000-4000-8000-00000000000a', 'race-1489@example.test', 'Ann', 'owner');
insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, surface_kind, status, icon, source_kind, repository_key)
select id::uuid, '14890000-0000-4000-8000-000000000001', slug, slug, 'products', 'live_build', kind, 'active', icon, 'code_repo', 'surfaces/' || slug
from (values ('14890000-0000-4000-8000-000000000011', 'race-site', 'website', 'page'), ('14890000-0000-4000-8000-000000000012', 'race-board', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000013', 'race-late-site', 'website', 'page'), ('14890000-0000-4000-8000-000000000014', 'race-first-board', 'dashboard', 'chart'),
	('14890000-0000-4000-8000-000000000015', 'race-swap-a', 'dashboard', 'chart'), ('14890000-0000-4000-8000-000000000016', 'race-swap-b', 'dashboard', 'chart')) as made(id, slug, kind, icon);

update public.qorpera_surface_settings set enabled = true;
select dblink_connect(name, 'dbname=' || current_database()) from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
select set_config('qorpera_test.' || name || '_pid', (select pid::text from dblink(name, 'select pg_backend_pid()') as b(pid integer)), false)
from unnest(array['race_hold', 'race_act']) name \g /dev/null
select dblink_exec(name, 'set lock_timeout = ''20s''') from unnest(array['race_hold', 'race_act']) name \g /dev/null
select dblink_exec(name, 'set request.jwt.claims = ''{"role":"authenticated","sub":"14890000-0000-4000-8000-00000000000a"}''')
from unnest(array['race_hold', 'race_act']) name \g /dev/null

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

select dblink_disconnect(name) from unnest(array['race_hold', 'race_act', 'race_look']) name \g /dev/null
update public.qorpera_surface_settings set enabled = false;
delete from public.qorpera_surfaces where profile_id = '14890000-0000-4000-8000-000000000001';
delete from public.qorpera_profiles where id = '14890000-0000-4000-8000-000000000001';
delete from auth.users where id = '14890000-0000-4000-8000-00000000000a';
