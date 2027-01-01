-- @fixture 1541_letters_and_who_decided.test.sql until "savepoint lw_ready;"
savepoint lw_ready;

do $$
declare v_waits uuid; v jsonb; v_mail uuid := extensions.gen_random_uuid(); v_box public.qorpera_company_mailboxes%rowtype; v_other constant uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	v_box := pg_temp.lw_mailbox();
	perform pg_temp.tr_starts();
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_waits := pg_temp.lw_asks('y1', 'ole@example.com');
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, attempt_count, thread, settled_at)
	values (v_mail, v_box.profile_id, v_box.environment_id, v_box.id, v_other, 'again', extensions.gen_random_uuid(), 'Co-Founder', array['ole@example.com'], 'Your flat tyre', 'We come on Wednesday.', 'sent', 1, repeat('o', 43), clock_timestamp());
	set local session_replication_role = origin;
	v := pg_temp.lw_letters(format('p_thread_id => %L', (pg_temp.tr_thread()).id)) -> 'letters';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,letterId}' = v_waits::text, '1: somebody else''s letter with the same words is not this agent''s: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answer = 'allow_once', answered_by_user_id = pg_temp.cis_dana(), answered_at = clock_timestamp(), consumed_at = (select mail.created_at - interval '1 second' from public.qorpera_company_mail_outbox as mail where mail.id = v_mail), consumed_run_id = v_other where id = v_waits;
	set local session_replication_role = origin;
	v := pg_temp.lw_letters(format('p_thread_id => %L', (pg_temp.tr_thread()).id)) -> 'letters';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,letterId}' = v_mail::text and v #>> '{0,threadId}' = (pg_temp.tr_thread()).id::text and v #>> '{0,by}' = (pg_temp.tr_thread()).name and v #>> '{0,why,kind}' = 'yes',
		'2: after the yes it is sent by another run, and still the letter of whoever wrote it: ' || v::text);
	perform pg_temp.base_assert(pg_temp.lw_letters() #>> '{letters,0,by}' = (pg_temp.tr_thread()).name, '2: among all letters, too');
end $$;
rollback to savepoint lw_ready;

do $$
declare v jsonb; v_id constant uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.tr_starts();
	set local session_replication_role = replica;
	update public.qorpera_thread_rounds set began = true, started_at = clock_timestamp() - interval '8 days', ended_at = clock_timestamp() - interval '6 days', ended_as = 'moved' where thread_id = v_id;
	set local session_replication_role = origin;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_agents_use(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert((v #>> '{agents,0,seconds}')::integer between 86390 and 86410 and v #>> '{agents,0,threadId}' = v_id::text and v ->> 'seconds' = v #>> '{agents,0,seconds}', '3: of a round that began before the week only the week counts: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_thread_rounds set ended_at = clock_timestamp() - interval '7 days 1 hour' where thread_id = v_id;
	set local session_replication_role = origin;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_agents_use(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v -> 'agents' = '[]' and v -> 'seconds' = '0', '3: and nothing from before it: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', extensions.gen_random_uuid(), format('select public.qorpera_read_agents_use(%L)', pg_temp.clp_company()))) <> 'ok', '4: nobody from outside reads it');
end $$;
rollback to savepoint lw_ready;

do $$
declare v_box public.qorpera_company_mailboxes%rowtype; v_delivery constant uuid := extensions.gen_random_uuid(); v jsonb;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_box := pg_temp.lw_mailbox();
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', v_delivery, 'thread_id', repeat('s', 43), 'profile_id', v_box.profile_id, 'environment_id', v_box.environment_id, 'mailbox_id', v_box.id,
		'received_at', clock_timestamp(), 'from_address', 'sara@example.com', 'from_name', 'Sara', 'subject', 'When?', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb, 'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*;
	set local session_replication_role = origin;
	v := public.qorpera_letter_received(v_box.profile_id, v_delivery::text);
	perform pg_temp.base_assert(v ->> 'from' = 'Sara' and v ->> 'address' = 'sara@example.com', '5: what a letter answers names its sender and the address: ' || v::text);
end $$;
rollback;
