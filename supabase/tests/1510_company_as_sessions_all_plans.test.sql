-- @fixture 1501_work_over_all_plans.test.sql until "savepoint ap_ready;"

create function pg_temp.sp_read() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.sp_has(p_want jsonb, p_step text) returns void language plpgsql as $$
declare v jsonb := pg_temp.sp_read();
begin
	perform pg_temp.base_assert(v @> p_want, p_step || ': ' || p_want::text || ', not ' || jsonb_build_object('places', v -> 'places', 'plans', v -> 'plans',
		'still', v -> 'still', 'login', v #> '{checkIn,login}')::text);
end $$;
savepoint sp_ready;

do $$
begin
	perform pg_temp.sp_has('{"places":2,"plans":1}', 'one plan is in use, and the other gives this company no agents');
	update public.qorpera_fill_places_companies set all_plans = true;
	perform public.qorpera_link_company_plans(pg_temp.clp_company());
	perform pg_temp.sp_has('{"places":4,"plans":2}', 'work over all plans: the sum');
	perform pg_temp.base_assert((select filled.places = 4 from public.qorpera_filled_company(pg_temp.clp_company(), clock_timestamp()) as filled), 'as the platform counts them');
	perform pg_temp.ap_places('login', 0, '5 days', 'share_used');
	perform pg_temp.sp_has('{"places":2,"plans":2,"checkIn":{"login":{"state":"ready","until":null}}}', 'one has used its share, and work goes on');
	perform pg_temp.ap_places('two', 0, '2 days', 'share_used');
	perform pg_temp.sp_has('{"places":0,"plans":2,"still":{"why":"plans_used_up"}}', 'room on none of them');
	perform pg_temp.base_assert((pg_temp.sp_read() #>> '{still,until}')::timestamptz between now() + interval '47 hours' and now() + interval '49 hours', 'until the first has room again');
end $$;
rollback to savepoint sp_ready;

do $$
begin
	update public.qorpera_fill_places_companies set all_plans = true;
	perform public.qorpera_link_company_plans(pg_temp.clp_company());
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.sp_has('{"places":2,"plans":1,"checkIn":{"login":{"state":"ready"}}}', 'a refused plan takes its places with it, and the check-in goes on with the other');
	perform pg_temp.base_assert(coalesce(pg_temp.sp_read() #>> '{still,why}', '') not in ('refused', 'signed_out', 'used_up'), 'so no login holds the company up');
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);
	perform pg_temp.sp_has('{"places":null,"plans":0}', 'none is left, and no number is shown');
	perform pg_temp.base_assert(pg_temp.sp_read() #>> '{still,why}' in ('refused', 'signed_out'), 'then it says so: ' || (pg_temp.sp_read() -> 'still')::text);
end $$;
rollback to savepoint sp_ready;

do $$
begin
	update public.qorpera_fill_places_companies set all_plans = true;
	perform public.qorpera_link_company_plans(pg_temp.clp_company());
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.ap_looks_on('two') and pg_temp.ap_full(pg_temp.cwf_go(pg_temp.fp_check_in()), '5 hours') = 'queued', 'a plan is full in the middle of work');
	perform pg_temp.sp_has('{"places":2,"plans":2,"checkIn":{"login":{"state":"ready"}}}', 'it has no places until it is back, whatever was reckoned for it');
	perform pg_temp.ap_places('login', 0, '5 days', 'share_used');
	perform pg_temp.sp_has('{"places":0,"still":{"why":"plans_used_up"}}', 'nor has the other');
	perform pg_temp.base_assert((pg_temp.sp_read() #>> '{still,until}')::timestamptz between now() + interval '4 hours' and now() + interval '6 hours', 'the full one is back before its week begins again');
end $$;
rollback to savepoint sp_ready;

do $$
begin
	perform pg_temp.fp_last_look('11 minutes');
	perform pg_temp.base_assert(pg_temp.ap_looks_on('one') and pg_temp.ap_full(pg_temp.cwf_go(pg_temp.fp_check_in()), '5 hours') = 'queued', 'the one plan in use is full');
	perform pg_temp.sp_has('{"places":0,"plans":1}', 'then it has no room, whatever was reckoned this hour');
end $$;
rollback to savepoint sp_ready;

do $$
begin
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.sp_has('{"places":null,"plans":0}', 'the one plan in use is refused: no empty places are shown');
end $$;
rollback to savepoint sp_ready;

do $$
begin
	update public.qorpera_fill_places_companies set all_plans = true;
	perform public.qorpera_link_company_plans(pg_temp.clp_company());
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.ap_places('two', 0, '2 days', 'share_used');
	perform pg_temp.base_assert(pg_temp.ap_check_in_on() = 'one', 'the check-in stands on the refused plan');
	perform pg_temp.sp_has('{"places":0,"plans":1,"still":{"why":"plans_used_up"}}', 'one refused and the other used up');
	perform pg_temp.base_assert((pg_temp.sp_read() #>> '{still,until}')::timestamptz between now() + interval '47 hours' and now() + interval '49 hours',
		'it goes on by itself when the other has room again');
end $$;
rollback to savepoint sp_ready;

do $$
begin
	perform pg_temp.ap_places('login', 0, '2 days', 'share_used');
	perform pg_temp.sp_has('{"places":0,"plans":1,"still":{"why":"plans_used_up"},"checkIn":{"login":{"state":"ready"}}}', 'the plan is fine, but the company has used its share of it');
	perform pg_temp.base_assert((pg_temp.sp_read() #>> '{still,until}')::timestamptz between now() + interval '47 hours' and now() + interval '49 hours', 'until its share comes back');
	update public.qorpera_fill_places_companies set all_plans = true;
	perform public.qorpera_link_company_plans(pg_temp.clp_company());
	perform pg_temp.cis_refuse(pg_temp.cis('two')::uuid);
	perform pg_temp.ap_places('login', 0, '2 days', 'share_used');
	perform pg_temp.sp_has('{"places":0,"plans":1,"still":{"why":"plans_used_up"}}', 'nor does a refused second plan change that');
end $$;
rollback;
