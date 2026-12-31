-- @fixture 913_folder_core_event_wakes.test.sql until "-- 2. The rules"
select set_config('request.jwt.claims', '{"role":"service_role"}', true) \g /dev/null
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true;
insert into public.qorpera_company_mailboxes(hook_id, profile_id, environment_id, local_part)
values ('91300000-0000-4000-8000-0000000000b2', '70700000-0000-4000-8000-000000000010', '70700000-0000-4000-8000-000000000020', 'hej.wakes');

create function pg_temp.wl_send(p_n integer) returns text language sql as $$
	select public.qorpera_receive_website_letter(id, 'hej.wakes@mail.example.test', 'network ' || p_n, jsonb_build_object(
		'schema', 'qorpera.mail/v1', 'emailId', id, 'subject', 'Cups', 'from', 'a' || p_n || '@example.org',
		'to', '[]'::jsonb, 'text', 'Letter')::text) ->> 'outcome'
	from (select '14830000-0000-4000-8000-' || lpad(p_n::text, 12, '0') as id) as letter
$$;
create function pg_temp.wl_waiting() returns bigint language sql as $$
	select count(*) from public.qorpera_event_listener_cursors as cursor,
		public.qorpera_event_listener_waiting(cursor, null, 1000)
	where cursor.routine_id = '91300000-0000-4000-8000-0000000000e2' and cursor.active
$$;

do $$
declare v_hour timestamptz;
begin
	if extract(minute from clock_timestamp()) = 59 and extract(second from clock_timestamp()) > 40 then
		perform pg_sleep(61 - extract(second from clock_timestamp())); end if;
	v_hour := date_trunc('hour', clock_timestamp(), 'UTC');
	for i in 1..30 loop
		perform pg_temp.is(pg_temp.wl_send(i), 'accepted', 'letter ' || i);
		if i % 10 = 0 then delete from public.qorpera_website_letter_counts where scope = 'mailbox-minute'; end if;
	end loop;
	perform pg_temp.is((select count(*) from public.qorpera_mail_received where sender_unchecked)::text, '30',
		'a member sees every letter at once');
	perform pg_temp.is(pg_temp.wl_waiting()::text, '3', 'the first of an hour wake at once');
	perform pg_temp.is((select string_agg(n::text, ',' order by shown) from (select verified_at as shown, count(*) as n
		from public.qorpera_event_deliveries where website_letter and verified_at > clock_timestamp() group by 1) as later), '20,7',
		'the rest wait together, a run''s fill an hour');
	perform pg_temp.is((select min(verified_at) from public.qorpera_event_deliveries where website_letter
		and verified_at > clock_timestamp())::text, (v_hour + interval '1 hour')::text, 'until the next hour');
	perform pg_temp.is(pg_temp.drain() ->> 'wakes', '1', 'one wake');
	update public.qorpera_event_listener_cursors set taken_before = clock_timestamp() - interval '1 minute'
	where routine_id = '91300000-0000-4000-8000-0000000000e2';
	perform pg_temp.deliver('91300000-0000-4000-8000-0000000000b2', 'mail.received');
	perform pg_temp.is(pg_temp.wl_waiting()::text, '4', 'an email is seen at once beside them');
	update public.qorpera_event_deliveries set verified_at = clock_timestamp()
	where website_letter and verified_at = v_hour + interval '1 hour';
	perform pg_temp.is(pg_temp.wl_waiting()::text, '24', 'at the hour the letters that waited are shown');
end $$;
