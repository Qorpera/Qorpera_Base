-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(1), null);
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(8));
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 95 and 102
		and pg_temp.ap_share('first', 'two', pg_temp.ap_day(8)) between 95 and 102, 'two plans: both are used, and both last');
	perform pg_temp.ap_holds(pg_temp.ap_hours(pg_temp.ap_day(1), pg_temp.ap_day(6)) / 120 > 1.8 * 90 / 0.18 / 168,
		'two plans: nearly twice the three agents at once that one plan carries');
end $$;

rollback;
