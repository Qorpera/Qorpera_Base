-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(5), pg_temp.ap_day(3) + interval '20 minutes');
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(7));
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 95 and 102, 'gone: the plan that is left is used, and lasts');
	perform pg_temp.ap_holds(not exists (select 1 from pg_temp.ap_seen where login = pg_temp.cis('two')::uuid and at >= pg_temp.ap_day(3) + interval '20 minutes')
		and exists (select 1 from pg_temp.ap_seen where login = pg_temp.cis('two')::uuid), 'gone: the places of the other are gone with it');
	perform pg_temp.ap_holds(not exists (select 1 from public.qorpera_surface_sessions where state = 'queued' and created_at < pg_temp.ap_day(6)),
		'gone: nothing is left in the queue');
	perform pg_temp.ap_holds((select bool_and(stopped = false and trouble = 'signed_out' and login = pg_temp.cis('two')::uuid) and count(*) = 1
		from public.qorpera_login_troubles(pg_temp.cis_dana())), 'gone: and its owner is told');
end $$;

rollback;
