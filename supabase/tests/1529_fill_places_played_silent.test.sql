-- @fixture 1479_fill_places_played.test.sql until "savepoint fp_begin;"

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'silent');
	perform pg_temp.fp_holds(pg_temp.fp_count('started') = 0 and pg_temp.fp_count('look') between 40 and 48,
		'silent: a look every four hours once it is clear that nothing is to be done');
	perform pg_temp.fp_holds((select bool_and(left_empty > places - 0.1) from pg_temp.fp_days('1 day')),
		'silent: the empty places are said to be left empty');
end $$;

rollback;
