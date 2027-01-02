-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.wl_lines(p_part text) returns text language sql as $$
	select coalesce(string_agg(format('%s %s', line ->> 'kind', case when line ->> 'threadId' is null then 'of no thread' when line ->> 'threadId' = (pg_temp.tr_thread()).id::text then 'of the thread' else 'of another' end), ', ' order by line ->> 'kind'), 'none')
	from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) -> p_part) as line
$$;
create function pg_temp.wl_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), p_wanted))
$$;

do $$
declare v_binding jsonb;
begin
	perform pg_temp.wl_is('1: nobody works yet', pg_temp.wl_lines('working') || '; ' || pg_temp.wl_lines('waiting'), 'none; none');
	v_binding := pg_temp.tr_starts();
	perform pg_temp.wl_is('2: the round of a thread says whose it is', pg_temp.wl_lines('working'), 'agent of the thread');
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'One can book a time.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.wl_is('3: and so does the stranger who tries what it handed in', pg_temp.wl_lines('working') || '; ' || pg_temp.wl_lines('waiting'), 'none; stranger of the thread');
end $$;

do $$
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_start_surface_session(%L, %L)', pg_temp.cis('shop'), 'Show the prices'));
	perform pg_temp.wl_is('4: what a member has started belongs to none', pg_temp.wl_lines('waiting'), 'session of no thread, stranger of the thread');
end $$;
rollback;
