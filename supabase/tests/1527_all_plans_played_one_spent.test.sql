-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(5), null, pg_temp.ap_day(1.5));
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(5));
	perform pg_temp.ap_holds((select count(*) > 0 from public.qorpera_surface_sessions where state = 'queued' and worker_id is not null),
		'spent: work that had begun waits for its plan');
	perform pg_temp.ap_holds(pg_temp.ap_hours(pg_temp.ap_day(2), pg_temp.ap_day(5)) / 72 > 2.4,
		'spent: and the other plan is as busy as ever meanwhile');
end $$;

rollback;
