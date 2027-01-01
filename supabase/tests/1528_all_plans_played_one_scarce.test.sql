-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(3.5), null);
	perform pg_temp.ap_second_plan(100);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(7), pg_temp.ap_day(3.5));
	perform pg_temp.ap_holds(pg_temp.ap_used(pg_temp.cis('two')::uuid, pg_temp.ap_day(0), pg_temp.ap_day(3.5))
		>= 4 * pg_temp.ap_used(pg_temp.cis('login')::uuid, pg_temp.ap_day(0), pg_temp.ap_day(3.5)), 'scarce: the plan that starts afresh first does the work');
	perform pg_temp.ap_holds(pg_temp.ap_share('first', 'one', pg_temp.ap_day(7)) between 90 and 102,
		'scarce: and the other one, kept for later, is used to its end once there is more to do');
end $$;

rollback;
