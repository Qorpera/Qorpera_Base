-- @fixture 1541_letters_and_who_decided.test.sql until "savepoint lw_ready;"
create function pg_temp.tl_list(p_number integer default 1, p_newest integer default 8) returns text language sql as $$
	select coalesce(string_agg((letter.value #>> '{to,0}') || ' "' || (letter.value ->> 'subject') || '" ' || (letter.value ->> 'state') || coalesce(' by ' || (letter.value ->> 'wordsBy'), '')
		|| case when letter.value - array['at', 'to', 'subject', 'state', 'wordsBy', 'resend'] <> '{}' then ' AND MORE' else '' end, ', ' order by letter.place), 'none')
	from jsonb_array_elements(public.qorpera_thread_sent_letters(pg_temp.tr_thread(p_number), p_newest)) with ordinality as letter(value, place)
$$;
create function pg_temp.tl_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
-- WHY: how the agent that holds the card sends it: with a run of its own, which uses up the review.
create function pg_temp.tl_pressed(p_review uuid, p_run uuid, p_to text, p_subject text default 'Your flat tyre', p_status text default 'pending') returns uuid language plpgsql as $$
declare v_mail constant uuid := extensions.gen_random_uuid(); v_environment constant uuid := (select environment_id from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company());
begin
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answer = 'allow_once', answered_at = clock_timestamp(), answered_by_user_id = pg_temp.cis_dana(), consumed_at = clock_timestamp(), consumed_run_id = p_run where id = p_review;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, thread)
	select v_mail, pg_temp.clp_company(), v_environment, mailbox.id, p_run, 'call ' || v_mail, pg_temp.cis_agent(), 'Co-Founder at Bikes', array[p_to], p_subject, 'We come on Wednesday.', p_status, clock_timestamp(), repeat('t', 43)
	from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.removed_at is null order by mailbox.created_at limit 1;
	set local session_replication_role = origin;
	return v_mail;
end $$;
-- WHY: they answer a letter the company wrote long ago. A first letter to anybody waits for a yes, and that is 1565's.
create function pg_temp.tl_answered(p_from text) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, thread)
	select extensions.gen_random_uuid(), pg_temp.clp_company(), mailbox.environment_id, mailbox.id, extensions.gen_random_uuid(), 'call long ago ' || p_from, pg_temp.cis_agent(), 'Co-Founder at Bikes', array[p_from], 'Long ago', 'Hello.', 'sent', clock_timestamp() - interval '200 days', repeat('o', 43)
	from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.removed_at is null order by mailbox.created_at limit 1;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43), 'profile_id', pg_temp.clp_company(),
		'environment_id', mailbox.environment_id, 'mailbox_id', mailbox.id, 'received_at', clock_timestamp(), 'from_address', p_from, 'subject', 'Yes please', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb,
		'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).* from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() limit 1;
	set local session_replication_role = origin;
end $$;
create function pg_temp.tl_moved(p_number integer) returns text language sql as $$
	select public.qorpera_thread_moved(pg_temp.tr_thread(p_number), clock_timestamp() - interval '1 minute', clock_timestamp())::text
$$;
create function pg_temp.tl_begins() returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.lw_mailbox();
	v := pg_temp.tr_starts();
	perform pg_temp.tr_letters_on();
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.lw_as(pg_temp.cis_dana());
	return v;
end $$;
savepoint tl_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_waits uuid; v_mail uuid; v_run constant uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.tl_is('1: nothing written, nothing listed', pg_temp.tl_list(), 'none');
	v_waits := pg_temp.lw_asks('a1', 'ann@example.com');
	perform pg_temp.tl_is('1: one that waits for a yes is listed as that', pg_temp.tl_list(), 'ann@example.com "Your flat tyre" waits');
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answer = 'allow_once', answered_at = clock_timestamp() where id = v_waits;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('1: with the yes it may go any moment', pg_temp.tl_list(), 'ann@example.com "Your flat tyre" allowed');
	v_mail := pg_temp.tl_pressed(v_waits, v_run, 'ann@example.com');
	perform pg_temp.tl_is('2: the agent that holds the card sends it, and it stays this thread''s, once', pg_temp.tl_list(), 'ann@example.com "Your flat tyre" on_its_way');
	update public.qorpera_company_mail_outbox set status = 'sent', settled_at = clock_timestamp(), attempt_count = 1 where id = v_mail;
	perform pg_temp.tl_is('2: also when it is out', pg_temp.tl_list(), 'ann@example.com "Your flat tyre" sent');
	perform pg_temp.tl_is('2: and no other thread''s', pg_temp.tl_list(2), 'none');
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') #> '{sentLetters,0}' @> '{"to":["ann@example.com"],"subject":"Your flat tyre","state":"sent"}', '2: the thread reads it in its turn');
	insert into public.qorpera_company_mail_outbox select (jsonb_populate_record(mail, jsonb_build_object('id', extensions.gen_random_uuid(), 'call_id', 'its own ' || other.place, 'recipients_to', array[other.receiver], 'subject', other.subject, 'created_at', mail.created_at + other.later))).*
	from public.qorpera_company_mail_outbox as mail, (values (1, 'bo@example.com', 'Your flat tyre', interval '1 second'), (2, 'ann@example.com', 'Our own matter', interval '1 second'), (3, 'ann@example.com', 'Your flat tyre', interval '-1 hour')) as other(place, receiver, subject, later) where mail.id = v_mail;
	perform pg_temp.tl_is('3: what that agent writes for itself is not the thread''s', pg_temp.tl_list(), 'ann@example.com "Your flat tyre" sent');
	perform pg_temp.tl_answered('ann@example.com');
	perform pg_temp.tl_is('4: an answer to it moves the thread it was written for, and no other', pg_temp.tl_moved(1) || pg_temp.tl_moved(2), '{letter}{}');
end $$;
rollback to savepoint tl_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_waits uuid; v_mail uuid; v jsonb;
begin
	v_waits := pg_temp.lw_asks('b1', 'cy@example.com');
	v := pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, extensions.gen_random_uuid(), 'Your bike', 'We come on Thursday.'));
	v_mail := (v ->> 'mailId')::uuid;
	perform pg_temp.tl_is('5: one a member corrected is listed once, with the words that go out and whose they are', pg_temp.tl_list(), 'cy@example.com "Your bike" on_its_way by Dana');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 1, settled_at = clock_timestamp(), last_error = 'Invalid `to` field' where id = v_mail;
	perform pg_temp.tl_is('6: one that surely reached nobody says so', pg_temp.tl_list(), 'cy@example.com "Your bike" not_sent by Dana');
	update public.qorpera_company_mail_outbox set attempt_count = 8 where id = v_mail;
	perform pg_temp.tl_is('6: and one of which nobody knows says that', pg_temp.tl_list(), 'cy@example.com "Your bike" maybe_sent by Dana');
	update public.qorpera_company_mail_outbox set status = 'sent' where id = v_mail;
	perform pg_temp.tl_answered('cy@example.com');
	perform pg_temp.tl_is('6: an answer to it moves the thread too', pg_temp.tl_moved(1) || pg_temp.tl_moved(2), '{letter}{}');
end $$;
rollback to savepoint tl_ready;

create function pg_temp.tl_by_itself(p_run uuid, p_to text) returns uuid language plpgsql as $$
declare v_mail constant uuid := pg_temp.tl_pressed(null, p_run, p_to);
begin
	perform pg_temp.lw_asks('by itself ' || v_mail, p_to, jsonb_build_object('run_id', p_run, 'call_id', 'own:' || v_mail, 'decision', 'allow', 'approver_scope', null, 'card_session_id', null, 'reason', 'They asked us to write.', 'built_in', 'none'));
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set call_id = 'own:' || v_mail where id = v_mail;
	set local session_replication_role = origin;
	return v_mail;
end $$;
create function pg_temp.tl_why(p_mail uuid) returns text language sql as $$
	select letter.value #>> '{why,kind}' || ' ' || coalesce((select thread.number::text from public.qorpera_threads as thread where thread.id::text = letter.value ->> 'threadId'), 'nobody''s') from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'letterId' = p_mail::text
$$;
do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_first boolean; v_run uuid; v_own uuid; v_threads uuid; v_to text;
begin
	foreach v_first in array array[true, false] loop
		v_run := extensions.gen_random_uuid(); v_to := case when v_first then 'hal@example.com' else 'ida@example.com' end;
		if v_first then v_own := pg_temp.tl_by_itself(v_run, v_to); end if;
		v_threads := pg_temp.tl_pressed(pg_temp.lw_asks('e' || v_first, v_to), v_run, v_to);
		if not v_first then v_own := pg_temp.tl_by_itself(v_run, v_to); end if;
		perform pg_temp.tl_is('10: the same words to the same person from one run, ' || case when v_first then 'its own first' else 'the thread''s first' end || ': only the thread''s is the thread''s',
			(select string_agg(case own.mail_id when v_threads then 'the thread''s' when v_own then 'its own' end, ', ') from public.qorpera_thread_mails(pg_temp.tr_thread()) as own where own.mail_id in (v_own, v_threads)), 'the thread''s');
		perform pg_temp.tl_is('10: and the page gives each its own reason', (pg_temp.tl_why(v_threads) like 'yes %') || ' ' || (pg_temp.tl_why(v_own) like 'yes %'), 'true false');
		perform pg_temp.tl_is('10: and stands once in the list', (select count(*)::text from jsonb_array_elements(public.qorpera_thread_sent_letters(pg_temp.tr_thread(), 8)) as letter(value) where letter.value #>> '{to,0}' = v_to), '1');
		set local session_replication_role = replica;
		update public.qorpera_company_mail_outbox set status = 'cancelled' where id = v_threads;
		set local session_replication_role = origin;
		perform pg_temp.tl_answered(v_to);
		perform pg_temp.tl_is('10: an answer to what the other wrote for itself moves no thread', pg_temp.tl_moved(1), '{}');
		set local session_replication_role = replica;
		update public.qorpera_company_mail_outbox set status = 'sent' where id = v_threads;
		set local session_replication_role = origin;
		perform pg_temp.tl_is('10: one to the thread''s does', pg_temp.tl_moved(1), '{letter}');
		delete from public.qorpera_mail_received where from_address = v_to;
	end loop;
end $$;
rollback to savepoint tl_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v jsonb; v_no uuid; v_run constant uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.tl_answered('di@example.com');
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', '{"p_call_id":"m1","p_request":{"from":"hello","to":["di@example.com"],"subject":"A time for your bike","text":"Hello."}}');
	perform pg_temp.tl_is('7: one it sends itself', coalesce(v ->> 'error', pg_temp.tl_list()), 'di@example.com "A time for your bike" on_its_way');
	update public.qorpera_company_mail_outbox set status = 'cancelled';
	perform pg_temp.tl_is('7: taken back before anybody tried, it is none', pg_temp.tl_list(), 'none');
	update public.qorpera_company_mail_outbox set status = 'sent', created_at = clock_timestamp() - interval '1 hour';
	v_no := pg_temp.lw_asks('c1', 'eve@example.com', jsonb_build_object('answer', 'deny', 'answered_at', clock_timestamp()));
	perform pg_temp.tl_is('7: a no is none either', pg_temp.tl_list(), 'di@example.com "A time for your bike" sent');
	perform pg_temp.tl_pressed(pg_temp.lw_asks('c2', 'flo@example.com'), v_run, 'flo@example.com');
	perform pg_temp.tl_pressed(pg_temp.lw_asks('c3', 'gus@example.com', '{}', '{"subject":"Two"}'), v_run, 'gus@example.com', 'Two');
	perform pg_temp.tl_is('8: two that one run sent are two, the newest first', pg_temp.tl_list(), 'gus@example.com "Two" on_its_way, flo@example.com "Your flat tyre" on_its_way, di@example.com "A time for your bike" sent');
	perform pg_temp.tl_is('8: and no more than are asked for', pg_temp.tl_list(1, 2), 'gus@example.com "Two" on_its_way, flo@example.com "Your flat tyre" on_its_way');
	perform pg_temp.base_assert(not exists (select 1 from unnest(array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker']) as other(role) where has_function_privilege(other.role, 'public.qorpera_thread_mails(public.qorpera_threads)', 'execute')
		or has_function_privilege(other.role, 'public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', 'execute')), '9: and nobody else asks for them');
end $$;
rollback;
