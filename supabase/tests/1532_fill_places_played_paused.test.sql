-- @fixture 1479_fill_places_played.test.sql until "savepoint fp_begin;"

do $$
begin
	perform pg_temp.fp_play(pg_temp.fp_day(0), 'works', 0, tstzrange(pg_temp.fp_day(2), pg_temp.fp_day(4)));
	perform pg_temp.fp_holds(not exists (select 1 from public.qorpera_fill_places_log where kind in ('look', 'started')
		and at >= pg_temp.fp_day(2) and at < pg_temp.fp_day(4)), 'paused: nothing begins');
	perform pg_temp.fp_holds((select count(*) = 5 from pg_temp.fp_days('1 day') where percent >= 80), 'paused: the other five days are full');
	perform pg_temp.fp_holds(pg_temp.fp_used() between 95 and 99, 'paused: and the days after take up what was left');
end $$;

rollback;
