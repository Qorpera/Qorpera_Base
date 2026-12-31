-- @fixture 1493_a_refused_login_sends_a_mail.test.sql until "savepoint switched_off;"

create schema if not exists net;
create schema if not exists vault;
create temporary table mail_calls(url text, apikey text);
delete from public.qorpera_profile_invitation_deliveries;
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds integer default 5000)
returns bigint language sql as $$ insert into pg_temp.mail_calls values (url, headers ->> 'apikey') returning 1::bigint $$;
create table vault.decrypted_secrets(name text primary key, decrypted_secret text);

create function pg_temp.out_secret(p_name text, p_value text) returns void language sql as $$
	delete from vault.decrypted_secrets where name = p_name;
	insert into vault.decrypted_secrets select p_name, p_value where p_value is not null;
$$;
create function pg_temp.out_invite(p_email text, p_again boolean default false) returns jsonb language plpgsql as $$
begin
	if not p_again then perform set_config('qorpera.invitation_email_kicked', '', true); end if;
	return pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_invite_profile_member(%L, %L, ''viewer'')', pg_temp.clp_company(), p_email));
end $$;
create function pg_temp.out_calls() returns text[] language plpgsql as $$
declare v text[];
begin
	select coalesce(array_agg(url || ' ' || apikey), '{}') into v from pg_temp.mail_calls;
	delete from pg_temp.mail_calls;
	return v;
end $$;
create function pg_temp.out_trouble(p_mail text) returns text language sql as $$ select trouble from public.qorpera_platform_mails where mail = p_mail $$;
create function pg_temp.out_state(p_email text) returns text language sql as $$
	select delivery.status || coalesce(': ' || delivery.last_error, '') from public.qorpera_profile_invitation_deliveries as delivery
	join public.qorpera_profile_invitations as invitation on invitation.id = delivery.invitation_id where invitation.email = p_email
$$;
create function pg_temp.out_later(p_age interval) returns void language sql as $$
	update public.qorpera_platform_mails set called_at = called_at - p_age;
	update public.qorpera_profile_invitation_deliveries set updated_at = updated_at - p_age, next_attempt_at = next_attempt_at - p_age;
	update public.qorpera_profile_invitations set created_at = created_at - p_age;
$$;
create function pg_temp.out_claim() returns text[] language sql as $$
	select coalesce(array_agg(job ->> 'recipient_email' order by job ->> 'recipient_email'), '{}') from jsonb_array_elements(pg_temp.cis_service(format(
		'select public.qorpera_claim_profile_invitation_deliveries(10, %L)', extensions.gen_random_uuid()))) as job
$$;

do $$
declare v record; v_role text; v_name text;
begin
	for v in select * from (values
		('https://project.example.test', 'https://project.example.test/functions/v1/x'), ('https://project.example.test/', 'https://project.example.test/functions/v1/x'),
		('http://api-gw:8000', 'http://api-gw:8000/functions/v1/x'), ('http://127.0.0.1:8000/', 'http://127.0.0.1:8000/functions/v1/x'),
		('http://project.example.test', null), ('http://api-gw.example.test:8000', null), ('http://api-gw:8000@example.test', null), ('http://api-gw:8000/x', null),
		('http://127.0.0.1.example.test', null), ('http://10.0.0.5:8000', null), ('http://gateway:8000', null), (E'http://api-gw:8000\nx', null), ('api-gw:8000', null), (null, null)
	) as address(given, taken) loop
		perform pg_temp.base_assert(public.qorpera_function_address(v.given, 'x') is not distinct from v.taken, 'the key goes over plain http only inside the machine: ' || coalesce(v.given, 'nothing'));
	end loop;
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_name in array array['qorpera_call_mail_function(text)', 'qorpera_hand_over_mails(text)', 'qorpera_note_mail_trouble(text,text)', 'qorpera_mail_function_took(text)',
			'qorpera_invitation_mail_tick()', 'qorpera_requeue_held_invitation_mails()', 'qorpera_profile_invitation_email_kick()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_name, 'execute'), v_role || ' runs no ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_platform_mails', 'select'), v_role || ' reads nothing of it');
	end loop;
end $$;

savepoint nothing_set;
do $$
declare v jsonb; v_since timestamptz; v_held constant text := 'failed: Qorpera cannot send this email right now.';
begin
	v := pg_temp.out_invite('first@example.test');
	perform pg_temp.base_assert(v #>> '{delivery,status}' = 'failed' and v #>> '{delivery,last_error}' = 'Qorpera cannot send this email right now.',
		'whoever invites sees at once that the mail did not go out: ' || v::text);
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') = 'no_address' and pg_temp.out_trouble('login') is null, 'and the platform what is missing');
	perform pg_temp.out_invite('same@example.test', true);
	perform pg_temp.base_assert(pg_temp.out_state('same@example.test') = v_held, 'so does every other invitation made with it');
	perform pg_temp.out_secret('qorpera_project_url', 'http://project.example.test');
	perform pg_temp.out_invite('second@example.test');
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') = 'address_outside', 'plain http to elsewhere is refused');
	perform pg_temp.out_secret('qorpera_project_url', 'http://api-gw:8000');
	perform pg_temp.out_invite('third@example.test');
	select since into v_since from public.qorpera_platform_mails where mail = 'invitation';
	perform pg_temp.out_invite('fourth@example.test');
	perform public.qorpera_invitation_mail_tick();
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') = 'no_key' and v_since = (select since from public.qorpera_platform_mails where mail = 'invitation'),
		'the same trouble is said once');
	perform pg_temp.base_assert(pg_temp.out_calls() = '{}', 'and nobody was called');

	update public.qorpera_profile_invitations set created_at = created_at - interval '8 days' where email in ('first@example.test', 'same@example.test');
	update public.qorpera_profile_invitations set created_at = created_at - interval '6 days' where email = 'second@example.test';
	update public.qorpera_profile_invitations set expires_at = clock_timestamp() - interval '1 minute' where email = 'third@example.test';
	perform pg_temp.out_secret('qorpera_invitation_worker_key', 'made-up-key');
	perform pg_temp.base_assert(public.qorpera_invitation_mail_tick(), 'once it is set the function is called for what was held');
	perform pg_temp.base_assert(pg_temp.out_calls() = '{http://api-gw:8000/functions/v1/profile-invitation-email made-up-key}', 'at the gateway inside the machine, once');
	perform pg_temp.base_assert(pg_temp.out_claim() = '{fourth@example.test,second@example.test}', 'only what is open and younger than a week goes out');
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') is null, 'and the trouble is over');
	perform pg_temp.base_assert(pg_temp.out_state('first@example.test') = v_held, 'an older one stays unsent, and says so');
	perform pg_temp.base_assert(not public.qorpera_invitation_mail_tick() and pg_temp.out_calls() = '{}', 'nobody is called for it');
	perform set_config('qorpera.invitation_email_kicked', '', true);
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_retry_profile_invitation_delivery(%L, %L)', pg_temp.clp_company(),
		(select id from public.qorpera_profile_invitations where email = 'first@example.test')));
	perform pg_temp.base_assert(cardinality(pg_temp.out_calls()) = 1 and pg_temp.out_claim() = '{first@example.test}', 'until somebody asks for it');
end $$;
rollback to savepoint nothing_set;

do $$
declare v_since timestamptz;
begin
	perform pg_temp.out_secret('qorpera_project_url', 'https://project.example.test'); perform pg_temp.out_secret('qorpera_invitation_worker_key', 'made-up-key');
	perform pg_temp.out_invite('first@example.test');
	perform pg_temp.base_assert(pg_temp.out_state('first@example.test') = 'pending' and cardinality(pg_temp.out_calls()) = 1, 'with everything set the function is called');
	perform public.qorpera_invitation_mail_tick();
	perform pg_temp.base_assert(pg_temp.out_state('first@example.test') = 'pending' and pg_temp.out_trouble('invitation') is null, 'it is given time to answer');
	perform pg_temp.out_later('5 minutes');
	perform pg_temp.out_invite('second@example.test');
	perform public.qorpera_invitation_mail_tick();
	select since into v_since from public.qorpera_platform_mails where mail = 'invitation';
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') = 'not_taken' and pg_temp.out_state('first@example.test') like 'failed: Qorpera cannot%'
		and pg_temp.out_state('second@example.test') = 'pending', 'a function that is not there takes nothing, which is told');
	perform pg_temp.out_later('5 minutes');
	perform public.qorpera_invitation_mail_tick();
	perform pg_temp.base_assert(v_since = (select since from public.qorpera_platform_mails where mail = 'invitation') and pg_temp.out_state('second@example.test') like 'failed%', 'once');
	perform pg_temp.base_assert(pg_temp.out_claim() = '{first@example.test,second@example.test}' and pg_temp.out_trouble('invitation') is null, 'when it is there they go out');
end $$;
rollback to savepoint nothing_set;

do $$
declare v_since timestamptz; v jsonb; v_call text := pg_get_functiondef('net.http_post(text,jsonb,jsonb,jsonb,integer)'::regprocedure);
begin
	perform pg_temp.out_secret('qorpera_project_url', 'http://api-gw:8000'); perform pg_temp.out_secret('qorpera_invitation_worker_key', 'made-up-key');
	create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds integer default 5000)
	returns bigint language plpgsql as $f$ begin raise exception 'broken'; end $f$;
	perform pg_temp.out_invite('first@example.test');
	select since into v_since from public.qorpera_platform_mails where mail = 'invitation';
	perform public.qorpera_invitation_mail_tick();
	perform pg_temp.base_assert(pg_temp.out_trouble('invitation') = 'not_called' and pg_temp.out_state('first@example.test') like 'failed: Qorpera cannot%'
		and v_since = (select since from public.qorpera_platform_mails where mail = 'invitation'), 'a call that fails with an error is told, once, and nobody waits for that mail');
	perform set_config('qorpera.invitation_email_kicked', '', true);
	v := pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_retry_profile_invitation_delivery(%L, %L)', pg_temp.clp_company(),
		(select id from public.qorpera_profile_invitations where email = 'first@example.test')));
	perform pg_temp.base_assert(v ->> 'status' = 'failed', 'whoever asks for it again while the trouble stands is told so: ' || v::text);
	execute v_call;
	perform public.qorpera_invitation_mail_tick();
	perform pg_temp.base_assert(cardinality(pg_temp.out_calls()) = 1 and pg_temp.out_claim() = '{first@example.test}' and pg_temp.out_trouble('invitation') is null, 'afterwards it goes out');
end $$;
rollback to savepoint nothing_set;

do $$
declare v_given text;
begin
	create temporary table mail_made(id integer);
	create trigger mail_made after insert on pg_temp.mail_made for each row execute function public.qorpera_mail_outbox_kick();
	create temporary table call_made(id integer);
	create trigger call_made after insert on pg_temp.call_made for each row execute function public.qorpera_phone_call_dispatch_kick();
	perform pg_temp.out_secret('qorpera_mail_outbox_key', 'mail-key'); perform pg_temp.out_secret('qorpera_phone_call_dispatch_key', 'phone-key');
	foreach v_given in array array['http://api-gw:8000', 'https://project.example.test/', 'http://project.example.test'] loop
		perform pg_temp.out_secret('qorpera_project_url', v_given);
		perform set_config('qorpera.mail_outbox_kicked', '', true); perform set_config('qorpera.phone_call_dispatch_kicked', '', true);
		insert into pg_temp.mail_made values (1); insert into pg_temp.call_made values (1);
		perform pg_temp.base_assert(pg_temp.out_calls() = case when v_given = 'http://project.example.test' then '{}'::text[]
			else array[rtrim(v_given, '/') || '/functions/v1/mail-outbox mail-key', rtrim(v_given, '/') || '/functions/v1/phone-call-dispatch phone-key'] end,
			'the other two callers take the same addresses: ' || v_given);
	end loop;
end $$;
rollback to savepoint nothing_set;

do $$
begin
	perform pg_temp.out_secret('qorpera_project_url', 'http://api-gw:8000'); perform pg_temp.out_secret('qorpera_invitation_worker_key', 'made-up-key');
	perform pg_temp.base_assert(not public.qorpera_login_mail_tick() and pg_temp.out_calls() = '{}' and pg_temp.out_trouble('login') is null,
		'while its switch is off the mail about a login calls nobody, whatever is set');
	perform pg_temp.out_secret('qorpera_invitation_worker_key', null);
	update public.qorpera_login_mail_settings set enabled = true;
	perform pg_temp.base_assert(public.qorpera_login_mail_tick() and pg_temp.out_trouble('login') = 'no_key' and pg_temp.out_trouble('invitation') is null, 'the mail about a login says what it lacks too');
	perform pg_temp.out_secret('qorpera_invitation_worker_key', 'made-up-key');
	perform public.qorpera_login_mail_tick();
	perform pg_temp.base_assert(pg_temp.out_calls() = '{http://api-gw:8000/functions/v1/login-mail made-up-key}', 'and is called for inside the machine');
	perform pg_temp.out_later('10 minutes');
	perform public.qorpera_login_mail_tick();
	perform pg_temp.base_assert(pg_temp.out_trouble('login') = 'not_taken', 'a function that is not there is told');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.mail_claim()) = 1 and pg_temp.out_trouble('login') is null, 'until it takes a mail');
end $$;
rollback;
