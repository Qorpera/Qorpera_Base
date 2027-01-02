-- @fixture 1479_fill_places_played.test.sql until "savepoint fp_begin;"

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'fails');
	perform pg_temp.fp_holds(pg_temp.fp_count('failed') between 40 and 50 and pg_temp.fp_count('done') = 0,
		'fails: work that always fails is tried a few times a day');
	perform pg_temp.fp_holds((select bool_and(left_empty = 0) from pg_temp.fp_days('1 day')), 'fails: and is not taken for nothing to do');
end $$;

rollback;
