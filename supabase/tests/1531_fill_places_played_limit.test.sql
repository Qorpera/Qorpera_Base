-- @fixture 1479_fill_places_played.test.sql until "savepoint fp_begin;"

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'works', 90);
	perform pg_temp.fp_holds(not exists (select 1 from public.qorpera_fill_places_log where at < pg_temp.fp_day(6.5)),
		'limit: a plan its owner used up brings no look and no work');
	perform pg_temp.fp_holds(pg_temp.fp_count('started') > 10 and pg_temp.fp_used() between 95 and 99, 'limit: until the kept tenth is free');
end $$;

rollback;
