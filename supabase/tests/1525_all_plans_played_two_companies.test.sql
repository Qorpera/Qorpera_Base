-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
begin
	insert into pg_temp.ap_plans values ('two', pg_temp.cis('two')::uuid, pg_temp.ap_day(1), null);
	perform pg_temp.ap_second_company();
	perform pg_temp.ap_second_plan(50);
	perform pg_temp.ap_play(pg_temp.ap_day(0), pg_temp.ap_day(8));
	perform pg_temp.ap_holds((select bool_and(share.used between 45 and 52) from (values (pg_temp.ap_share('first', 'one', pg_temp.ap_day(7))),
		(pg_temp.ap_share('first', 'two', pg_temp.ap_day(8))), (pg_temp.ap_share('second', 'one', pg_temp.ap_day(7))),
		(pg_temp.ap_share('second', 'two', pg_temp.ap_day(8)))) as share(used)),
		'two companies: each has its half of each plan to the end, also the one that began nothing for three days');
end $$;

rollback;
