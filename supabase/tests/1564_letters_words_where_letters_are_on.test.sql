-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.lw_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.lw_letter(p_n integer, p_from text, p_subject text, p_more jsonb default '{}') returns void language plpgsql as $$
declare v jsonb; v_id constant text := '15640000-0000-4000-8000-' || lpad(p_n::text, 12, '0');
begin
	v := public.qorpera_receive_mail(v_id, array['hej.cykler@mail.example.test'], (jsonb_build_object('schema', 'qorpera.mail/v1', 'emailId', v_id, 'subject', p_subject, 'from', p_from, 'to', jsonb_build_array('hej.cykler@mail.example.test'),
		'automated', false, 'messageId', '<' || p_n || '@mail.example.test>', 'text', 'My bike is broken.', 'authentication', '{"spf":"pass","dkim":"pass","dmarc":"pass"}'::jsonb) || p_more)::text);
	perform pg_temp.base_assert(v #>> '{results,0,outcome}' = 'accepted', 'the letter arrives: ' || v::text);
end $$;
create function pg_temp.lw_heard(p_turn jsonb) returns text language sql as $$
	select coalesce(string_agg(format('%s / %s / %s', letter.value ->> 'mailbox', coalesce(letter.value ->> 'from', 'null'), coalesce(letter.value ->> 'subject', 'null')), '; ' order by letter.value ->> 'subject', letter.value ->> 'from'), 'none') from jsonb_array_elements(p_turn -> 'letters') as letter(value)
$$;
create function pg_temp.lw_silent(p_turn jsonb) returns boolean language sql as $$
	select jsonb_array_length(p_turn -> 'letters') = 2 and p_turn::text not like '%anna%' and p_turn::text not like '%flat%' and p_turn::text not like '%bo@example%' and p_turn::text not like '%No subject%'
		and (select bool_and(letter.value -> 'from' = 'null' and letter.value -> 'subject' = 'null') from jsonb_array_elements(p_turn -> 'letters') as letter(value))
$$;
create function pg_temp.lw_letters_on(p_on boolean) returns void language plpgsql as $$
begin
	execute format('create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '''' as ''select %s''', p_on::text);
	update public.qorpera_fill_places_companies set letters_from = clock_timestamp() where profile_id = pg_temp.clp_company();
end $$;
select pg_temp.base_claims('service_role');
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
update public.qorpera_event_intake_settings set enabled = true, public_url = 'https://intake.example.test';
select pg_temp.cis_member((pg_temp.base_owner() ->> 'userId')::uuid, format('select to_jsonb(public.qorpera_create_company_mailbox(%L, %L, ''hej.cykler'', ''Customers''))', pg_temp.clp_company(), pg_temp.cwf_environment()));

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.lw_letter(1, 'Anna <anna@example.org>', E'A flat\n  tyre');
	perform pg_temp.lw_letter(2, 'Bo <bo@example.org>', '');
	perform pg_temp.lw_letter(3, 'News <news@example.org>', 'This week', '{"automated":true}');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.lw_is('1: where letters are off, a round hears that two came', pg_temp.lw_heard(v), 'hej.cykler@mail.example.test / null / null; hej.cykler@mail.example.test / null / null');
	perform pg_temp.base_assert((select bool_and((letter.value ->> 'at')::timestamptz > clock_timestamp() - interval '1 minute' and letter.value ? 'hasIt' and letter.value ? 'letterId') from jsonb_array_elements(v -> 'letters') as letter(value)), '1: with when, and who has each: ' || (v -> 'letters')::text);
	perform pg_temp.base_assert(pg_temp.lw_silent(v), '1: and no word of them anywhere in the round');

	perform pg_temp.lw_letters_on(true);
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.lw_is('2: where letters are on, it hears who wrote and the subject', pg_temp.lw_heard(v), 'hej.cykler@mail.example.test / anna@example.org / A flat tyre; hej.cykler@mail.example.test / bo@example.org / No subject');
	perform pg_temp.lw_letters_on(false);
	perform pg_temp.base_assert(pg_temp.lw_silent(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn')), '3: and not once they are off again');
end $$;
