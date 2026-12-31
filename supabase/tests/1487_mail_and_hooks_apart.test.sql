-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"
select pg_temp.base_claims('service_role');
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true;
update public.qorpera_event_intake_settings set enabled = true, company_hourly_deliveries = 8;
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select public.qorpera_create_company_mailbox('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'hej.base', 'Customers') \g /dev/null
select pg_temp.base_claims('service_role');
insert into public.qorpera_event_hooks(id, profile_id, environment_id, name, purpose, proof, address, max_body_bytes, per_minute,
	created_by_user_id)
values ('14870000-0000-4000-8000-0000000000b1', '92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'payments', 'Payments.', 'address', repeat('A', 43), 65536, 60, '92400000-0000-4000-8000-000000000001');

create function pg_temp.ma_mail(p_from text, p_text text default 'Hi') returns text language sql as $$
	select public.qorpera_receive_mail(id, array['hej.base@mail.example.test'], jsonb_build_object('schema', 'qorpera.mail/v1',
		'emailId', id, 'from', p_from, 'subject', 'Hi', 'to', '[]'::jsonb, 'text', p_text)::text) #>> '{results,0,outcome}'
	from (select extensions.gen_random_uuid()::text as id) as mail
$$;
create function pg_temp.ma_hook() returns text language sql as $$
	select public.qorpera_receive_event(repeat('A', 43), 'application/json', '{"content-type":"application/json"}',
		encode(convert_to(jsonb_build_object('id', extensions.gen_random_uuid())::text, 'UTF8'), 'base64')) ->> 'outcome'
$$;
create function pg_temp.ma_is(p_got text, p_want text, p_what text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_want then raise exception '%: got %, want %', p_what, p_got, p_want; end if;
end $$;
create function pg_temp.ma_clear() returns void language sql as $$
	delete from public.qorpera_event_intake_usage; delete from public.qorpera_mail_sender_usage;
$$;

do $$
begin
	for i in 1..8 loop perform pg_temp.ma_is(pg_temp.ma_mail('a@s' || i || '.example'), 'accepted', 'mail ' || i); end loop;
	perform pg_temp.ma_is(pg_temp.ma_mail('a@s9.example'), 'limited', 'mail past its own room');
	for i in 1..8 loop perform pg_temp.ma_is(pg_temp.ma_hook(), 'accepted', 'hook ' || i || ' beside full mail'); end loop;
	perform pg_temp.ma_is(pg_temp.ma_hook(), 'limited', 'a hook past its own room');
	perform pg_temp.ma_is((select deliveries || '|' || mail_deliveries from public.qorpera_event_intake_usage), '8|8', 'counted apart');

	perform pg_temp.ma_clear();
	for i in 1..8 loop perform pg_temp.ma_hook(); end loop;
	perform pg_temp.ma_is(pg_temp.ma_mail('a@s1.example'), 'accepted', 'mail beside full hooks');

	perform pg_temp.ma_clear();
	perform pg_temp.ma_is(pg_temp.ma_mail('Bo <bo@one.example>'), 'accepted', 'a sender''s first');
	perform pg_temp.ma_is(pg_temp.ma_mail('BO@one.example'), 'accepted', 'a sender''s second');
	perform pg_temp.ma_is(pg_temp.ma_mail('Else <bo@one.example>'), 'limited', 'a sender''s third');
	perform pg_temp.ma_is(pg_temp.ma_mail('c@one.example'), 'accepted', 'another at the same domain');
	perform pg_temp.ma_is(pg_temp.ma_mail('d@one.example'), 'accepted', 'a fourth from the domain');
	perform pg_temp.ma_is(pg_temp.ma_mail('e@one.example'), 'limited', 'a fifth from the domain');
	perform pg_temp.ma_is(pg_temp.ma_mail('a@two.example'), 'accepted', 'another domain');
	perform pg_temp.ma_is((select sum(mail_deliveries) from public.qorpera_event_intake_usage)::text, '5', 'only what was stored counts');

	perform pg_temp.ma_clear();
	update public.qorpera_event_intake_settings set company_hourly_bytes = 40960;
	perform pg_temp.ma_is(pg_temp.ma_mail('a@big.example', repeat('x', 30000)), 'accepted', 'one large email');
	perform pg_temp.ma_is(pg_temp.ma_mail('a@big.example'), 'limited', 'the sender''s bytes');
	perform pg_temp.ma_is(pg_temp.ma_mail('a@small.example'), 'accepted', 'another sender');

	insert into public.qorpera_mail_sender_usage(profile_id, hour, sender_sha256, deliveries)
	values ('92400000-0000-4000-8000-000000000010', date_trunc('hour', clock_timestamp(), 'UTC') - interval '2 days', repeat('a', 64), 1);
	perform public.qorpera_purge_event_deliveries();
	if exists (select 1 from public.qorpera_mail_sender_usage where sender_sha256 = repeat('a', 64))
		or not exists (select 1 from public.qorpera_mail_sender_usage) then raise exception 'Old counts are not purged alone'; end if;
	if has_table_privilege('authenticated', 'public.qorpera_mail_sender_usage', 'SELECT')
		or has_function_privilege('authenticated', 'public.qorpera_mail_sender_has_room(uuid,text,bigint,integer,bigint)', 'EXECUTE') then
		raise exception 'Members can read senders'' counts'; end if;
end $$;
