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

do $$
begin
	for i in 1..8 loop perform pg_temp.ma_is(pg_temp.ma_mail('bo@one.example'), 'accepted', 'mail ' || i); end loop;
	perform pg_temp.ma_is(pg_temp.ma_mail('else@two.example'), 'limited', 'mail past its own room');
	for i in 1..8 loop perform pg_temp.ma_is(pg_temp.ma_hook(), 'accepted', 'hook ' || i || ' beside full mail'); end loop;
	perform pg_temp.ma_is(pg_temp.ma_hook(), 'limited', 'a hook past its own room');
	perform pg_temp.ma_is((select sum(deliveries) || '|' || sum(mail_deliveries) from public.qorpera_event_intake_usage), '8|8',
		'counted apart, and only what was stored');

	delete from public.qorpera_event_intake_usage;
	for i in 1..8 loop perform pg_temp.ma_hook(); end loop;
	perform pg_temp.ma_is(pg_temp.ma_mail('bo@one.example'), 'accepted', 'mail beside full hooks');

	delete from public.qorpera_event_intake_usage;
	update public.qorpera_event_intake_settings set company_hourly_bytes = 40960;
	perform pg_temp.ma_is(pg_temp.ma_mail('bo@one.example', repeat('x', 30000)), 'accepted', 'a large email');
	perform pg_temp.ma_is(pg_temp.ma_mail('bo@one.example', repeat('x', 30000)), 'limited', 'mail''s bytes');
	perform pg_temp.ma_is(pg_temp.ma_hook(), 'accepted', 'a hook beside mail''s full bytes');
end $$;
