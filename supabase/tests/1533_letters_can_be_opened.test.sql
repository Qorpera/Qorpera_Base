-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.lt_reads(p_user uuid, p_args text) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_read_letters(%L, %s)', pg_temp.clp_company(), p_args))
$$;
create function pg_temp.lt_refused(p_user uuid, p_args text) returns text language plpgsql as $$
begin
	perform pg_temp.lt_reads(p_user, p_args);
	return 'read';
exception when others then return sqlstate;
end $$;
savepoint lt_ready;

do $$
declare v_binding jsonb; v jsonb; v_letter jsonb; v_thread uuid := (pg_temp.tr_thread()).id; v_mine text := format('p_thread_id => %L', (pg_temp.tr_thread()).id); v_mail public.qorpera_company_mail_outbox%rowtype; v_run uuid; v_viewer uuid := extensions.gen_random_uuid();
	v_hook uuid := extensions.gen_random_uuid(); v_box uuid := extensions.gen_random_uuid(); v_environment uuid;
begin
	select environment_id into v_environment from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company();
	update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
	set local session_replication_role = replica;
	insert into public.qorpera_event_hooks select (jsonb_populate_record(null::public.qorpera_event_hooks, jsonb_build_object('id', v_hook, 'profile_id', pg_temp.clp_company(), 'environment_id', v_environment,
		'name', 'hello', 'purpose', 'mail', 'proof', 'mail', 'address', repeat('h', 43), 'status', 'active', 'max_body_bytes', 262144, 'per_minute', 60, 'created_by_user_id', pg_temp.cis_dana(),
		'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	insert into public.qorpera_company_mailboxes(id, hook_id, profile_id, environment_id, local_part, created_by_user_id) values (v_box, v_hook, pg_temp.clp_company(), v_environment, 'hello', pg_temp.cis_dana());
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43),
		'profile_id', pg_temp.clp_company(), 'environment_id', v_environment, 'mailbox_id', v_box, 'received_at', clock_timestamp() - interval '1 hour', 'from_address', 'kim@example.com', 'from_name', 'Kim', 'subject', 'Flat tyre', 'delivered_to', '{}',
		'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb, 'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) @> '{"schema":"qorpera.letters/v1","letters":[],"more":false}', 'nobody has written yet');
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, thread)
	select extensions.gen_random_uuid(), pg_temp.clp_company(), mailbox.environment_id, mailbox.id, extensions.gen_random_uuid(), 'call long ago ' || 'kim@example.com', pg_temp.cis_agent(), 'Co-Founder at Bikes', array['kim@example.com'], 'Long ago', 'Hello.', 'sent', clock_timestamp() - interval '200 days', repeat('o', 43)
	from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.removed_at is null order by mailbox.created_at limit 1;
	set local session_replication_role = origin;
	v_binding := pg_temp.tr_starts();
	v_run := (v_binding ->> 'runId')::uuid;
	perform pg_temp.tr_letters_on();
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', '{"p_call_id":"m1","p_request":{"from":"hello","to":["kim@example.com"],"subject":"A time for your bike","text":"Hello Kim. We come on Wednesday at ten."}}');
	select mail.* into v_mail from public.qorpera_company_mail_outbox as mail where mail.run_id = v_run;
	perform pg_temp.base_assert(v_mail.id is not null, 'the thread has written: ' || v::text);
	v_letter := pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0}';
	perform pg_temp.base_assert(v_letter @> jsonb_build_object('letterId', v_mail.id, 'state', 'sending', 'to', jsonb_build_array('kim@example.com'), 'subject', 'A time for your bike', 'by', (pg_temp.tr_thread()).name, 'threadId', v_thread)
		and v_letter ->> 'text' like 'Hello Kim. We come on Wednesday at ten.%' and v_letter -> 'answers' = '[]', 'the letter can be opened: to whom, what, the whole text: ' || v_letter::text);
	update public.qorpera_company_mail_outbox set status = 'sent', settled_at = clock_timestamp(), thread = repeat('a', 43) where id = v_mail.id;
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, to_jsonb(letter) || jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'received_at', clock_timestamp()))).*
	from public.qorpera_mail_received as letter where letter.from_address = 'kim@example.com' limit 1;
	insert into public.qorpera_event_deliveries(id, hook_id, profile_id, received_at, status, delivery_key, event_type, body, body_bytes, body_sha256, verified_at)
	select received.delivery_id, v_hook, pg_temp.clp_company(), received.received_at, 'verified', received.delivery_id::text, 'mail.received', convert_to('{"text":"Ten is fine."}', 'UTF8'), 23, repeat('a', 64), received.received_at
	from public.qorpera_mail_received as received where received.received_at > v_mail.created_at;
	set local session_replication_role = origin;
	v_letter := pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0}';
	perform pg_temp.base_assert(v_letter ->> 'state' = 'sent' and jsonb_array_length(v_letter -> 'answers') = 1 and v_letter #>> '{answers,0,fromAddress}' = 'kim@example.com' and v_letter #>> '{answers,0,text}' = 'Ten is fine.',
		'with the answer, and not the letter that came before it: ' || v_letter::text);
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox select (jsonb_populate_record(null::public.qorpera_company_mail_outbox, to_jsonb(v_mail) || jsonb_build_object('id', extensions.gen_random_uuid(), 'call_id', 'later', 'status', 'sent',
		'thread', repeat('a', 43), 'subject', 'One more thing', 'created_at', received.received_at - interval '1 millisecond', 'settled_at', received.received_at))).*
	from public.qorpera_mail_received as received where received.received_at > v_mail.created_at limit 1;
	set local session_replication_role = origin;
	v := pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) -> 'letters';
	perform pg_temp.base_assert((select jsonb_object_agg(letter.value ->> 'subject', jsonb_array_length(letter.value -> 'answers')) from jsonb_array_elements(v) as letter(value)) = '{"One more thing":1,"A time for your bike":0}',
		'an answer belongs to the newest letter before it, and only there: ' || v::text);
	delete from public.qorpera_company_mail_outbox where subject = 'One more thing';
	perform pg_temp.base_assert(pg_temp.lt_reads(pg_temp.cis_dana(), 'p_hours => 24') -> 'letters' = jsonb_build_array(v_letter), 'the last day of the company has the same letter: ' || (pg_temp.lt_reads(pg_temp.cis_dana(), 'p_hours => 24'))::text);
	set local session_replication_role = replica;
	update public.qorpera_mail_received set account = '{"service":"bank"}' where received_at > v_mail.created_at;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0,answers,0,text}' = 'null', 'what is kept hidden in the company''s mail is hidden here');
	update public.qorpera_company_mail_outbox set body = null where id = v_mail.id;
	perform pg_temp.base_assert(pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0,text}' = 'null', 'a text that was cleared is not made up');
	set local session_replication_role = replica;
	insert into public.qorpera_action_reviews select (jsonb_populate_record(null::public.qorpera_action_reviews, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', pg_temp.clp_company(), 'run_id', v_run,
		'call_id', 'm2', 'staff_agent_id', v_mail.staff_agent_id, 'tool_name', 'send_mail', 'effect', 'external', 'argument_sha256', repeat('c', 64), 'decision', 'ask', 'rule_ids', '{}', 'built_in', 'none', 'reason', 'A first letter.',
		'reviewer_model', 'm', 'approver_scope', 'owners_admins', 'created_at', clock_timestamp(),
		'action', jsonb_build_object('title', 'Send an email', 'arguments', '{"from":"hello","to":["new@example.com"],"subject":"Do you repair bikes?","text":"May I ask you something?"}')))).*;
	set local session_replication_role = origin;
	v_letter := pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0}';
	perform pg_temp.base_assert(v_letter @> '{"state":"waits","to":["new@example.com"],"subject":"Do you repair bikes?","text":"May I ask you something?"}' and v_letter -> 'answerIn' = 'null', 'what it wants to send can be read before it is sent: ' || v_letter::text);
	update public.qorpera_action_reviews set action = jsonb_build_object('title', 'Send an email', 'arguments', '{"to":["new@example.com"],"body":"?"}') where call_id = 'm2';
	v_letter := pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) #> '{letters,0}';
	perform pg_temp.base_assert(v_letter ->> 'state' = 'waits' and v_letter -> 'subject' = 'null' and v_letter -> 'text' = 'null', 'one that cannot be read says so, and is not an empty one: ' || v_letter::text);
	update public.qorpera_action_reviews set answer = 'deny', answered_at = clock_timestamp(), answered_by_user_id = pg_temp.cis_dana() where call_id = 'm2';
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.lt_reads(pg_temp.cis_dana(), v_mine) -> 'letters') = 1, 'and is gone once somebody said no');
	set local session_replication_role = replica;
	insert into public.qorpera_profile_members select (jsonb_populate_record(null::public.qorpera_profile_members, to_jsonb(member) || jsonb_build_object('user_id', v_viewer, 'role', 'viewer'))).*
	from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.cis_dana();
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lt_refused(v_viewer, v_mine) = 'read', 'whoever may read the company''s mail may read it here');
	perform pg_temp.base_assert(pg_temp.lt_refused(extensions.gen_random_uuid(), v_mine) = '42501', 'and no stranger');
	perform pg_temp.base_assert(pg_temp.lt_refused(pg_temp.cis_dana(), format('p_thread_id => %L', extensions.gen_random_uuid())) = 'P0002' and pg_temp.lt_refused(pg_temp.cis_dana(), 'null') = '22023'
		and pg_temp.lt_refused(pg_temp.cis_dana(), 'p_hours => 2000') = '22023', 'one thread of this company, or a time');
end $$;
rollback to savepoint lt_ready;
rollback;
