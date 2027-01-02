-- @fixture 1547_a_threads_letters.test.sql until "savepoint tl_ready;"
create function pg_temp.lp_request(p_to text, p_knows text default null, p_more jsonb default '{}') returns jsonb language sql as $$
	select jsonb_strip_nulls(jsonb_build_object('from', 'hello', 'to', jsonb_build_array(p_to), 'subject', 'A time for your bike', 'text', 'Hello.', 'knowsOf', p_knows)) || p_more
$$;
create function pg_temp.lp_asks(p_binding jsonb, p_to text, p_knows text default null, p_more jsonb default '{}') returns jsonb language sql as $$
	select pg_temp.tr_calls(p_binding, 'qorpera_thread_letter_asks', jsonb_build_object('p_request', pg_temp.lp_request(p_to, p_knows, p_more)))
$$;
create function pg_temp.lp_held(p_binding jsonb, p_to text, p_knows text default null, p_more jsonb default '{}') returns text language plpgsql as $$
declare v constant jsonb := pg_temp.lp_asks(p_binding, p_to, p_knows, p_more);
begin
	return coalesce(v ->> 'error', case v ->> 'held' when 'true' then 'held' else 'goes' end || coalesce((select string_agg(' ' || (other.value ->> 'by') || ' ' || (other.value ->> 'state'), ',' order by other.place) from jsonb_array_elements(v -> 'others') with ordinality as other(value, place)), ''));
end $$;
create function pg_temp.lp_forgets() returns void language sql as $$ delete from public.qorpera_thread_letters_told $$;
create function pg_temp.lp_moved(p_mail uuid, p_ago interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set created_at = clock_timestamp() - p_ago where id = p_mail;
	update public.qorpera_action_reviews as review set consumed_at = mail.created_at, answered_at = mail.created_at from public.qorpera_company_mail_outbox as mail where mail.id = p_mail and review.consumed_run_id = mail.run_id;
	set local session_replication_role = origin;
end $$;
create function pg_temp.lp_reviews(p_binding jsonb, p_call text, p_request jsonb, p_decision text default 'allow') returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews;
begin
	v := pg_temp.tr_calls(p_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', jsonb_build_object('callId', p_call, 'tool', 'send_mail', 'effect', 'external', 'argumentSha256', encode(extensions.digest(p_request::text, 'sha256'), 'hex'),
		'action', jsonb_build_object('title', 'Send an email', 'arguments', p_request::text), 'decision', p_decision, 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'It answers them.', 'proposedRule', null, 'reviewerModel', 'm')));
	perform pg_temp.base_assert(v ->> 'error' is null, 'the review is recorded: ' || v::text);
	select review.* into strict v_review from public.qorpera_action_reviews as review where review.run_id = (p_binding ->> 'runId')::uuid and review.call_id = p_call;
	return v_review;
end $$;
-- WHY: the card is made for who is asking, and without one a letter waits for nobody.
create function pg_temp.lp_waits(p_call text, p_to text, p_more jsonb default '{}') returns uuid language plpgsql as $$
declare v_review uuid;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_review := pg_temp.lw_asks(p_call, p_to, p_more);
	perform pg_temp.base_assert((select review.card_session_id is not null from public.qorpera_action_reviews as review where review.id = v_review), 'it is on a card');
	return v_review;
end $$;
create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '' as 'select true';
savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_run constant uuid := extensions.gen_random_uuid(); v_mail uuid; v jsonb;
begin
	perform pg_temp.tl_is('1: nobody has written, so nothing is held', pg_temp.lp_asks(v_binding, 'ann@example.com')::text, '{"held": false, "says": null, "others": [], "schema": "qorpera.thread-letter/v1"}');
	v_mail := pg_temp.tl_pressed(null, v_run, 'ann@example.com');
	v := pg_temp.lp_asks(v_binding, 'Ann@Example.com');
	perform pg_temp.base_assert(v ->> 'held' = 'true' and v ->> 'says' ~ '^Co-Founder wrote to ann@example\.com, \d+ [A-Z][a-z]{2} \d\d:\d\d UTC: "Your flat tyre"\. Nothing of yours was sent\. Read that first\. If your letter is still needed, send it again and say in knowsOf what you know of theirs and why yours is needed\.$'
		and v #>> '{others,0,says}' = 'We come on Wednesday.' and v #>> '{others,0,to}' = 'ann@example.com', '1: somebody has, and the thread reads who, when and what: ' || v::text);
	perform pg_temp.tl_is('2: without its sentence it is told again', pg_temp.lp_held(v_binding, 'ann@example.com') || ' | ' || pg_temp.lp_held(v_binding, 'ann@example.com', '  '), 'held Co-Founder on_its_way | held Co-Founder on_its_way');
	perform pg_temp.tl_is('2: with it the letter goes', pg_temp.lp_held(v_binding, 'ann@example.com', 'They asked Ann for a time, I have the price.'), 'goes Co-Founder on_its_way');
	perform pg_temp.tl_pressed(null, v_run, 'bo@example.com');
	perform pg_temp.tl_is('2: a sentence from habit counts for nothing', pg_temp.lp_held(v_binding, 'bo@example.com', 'I know.') || ' | ' || pg_temp.lp_held(v_binding, 'bo@example.com', 'I know.'), 'held Co-Founder on_its_way | goes Co-Founder on_its_way');
	perform pg_temp.tl_is('3: a copy counts as well', pg_temp.lp_held(v_binding, 'cy@example.com', null, '{"cc":["ann@example.com"]}'), 'held Co-Founder on_its_way');
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox select (jsonb_populate_record(mail, jsonb_build_object('id', extensions.gen_random_uuid(), 'call_id', 'copied', 'recipients_to', array['eve@example.com'], 'recipients_cc', array['flo@example.com']))).* from public.qorpera_company_mail_outbox as mail where mail.id = v_mail;
	insert into public.qorpera_company_mail_outbox select (jsonb_populate_record(mail, jsonb_build_object('id', extensions.gen_random_uuid(), 'call_id', 'elsewhere', 'profile_id', extensions.gen_random_uuid(), 'recipients_to', array['gus@example.com']))).* from public.qorpera_company_mail_outbox as mail where mail.id = v_mail;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('3: also one they were only copied in', pg_temp.lp_held(v_binding, 'flo@example.com'), 'held Co-Founder on_its_way');
	perform pg_temp.tl_is('3: what another company writes is nobody''s business here', pg_temp.lp_held(v_binding, 'gus@example.com'), 'goes');
	perform pg_temp.tl_is('3: and somebody else does not', pg_temp.lp_held(v_binding, 'cy@example.com') || ' | ' || pg_temp.lp_held(v_binding, 'ann+bike@example.com'), 'goes | goes');

	perform pg_temp.lp_forgets();
	perform pg_temp.lp_moved(v_mail, interval '47 hours');
	perform pg_temp.tl_is('4: two days count', pg_temp.lp_held(v_binding, 'ann@example.com'), 'held Co-Founder on_its_way');
	perform pg_temp.lp_moved(v_mail, interval '49 hours');
	perform pg_temp.tl_is('4: and not more', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
	perform pg_temp.lp_moved(v_mail, interval '1 hour');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 1, last_error = 'Invalid `to` field' where id = v_mail;
	perform pg_temp.tl_is('5: one that surely reached nobody does not count', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
	update public.qorpera_company_mail_outbox set attempt_count = 8 where id = v_mail;
	perform pg_temp.tl_is('5: one that may have does', pg_temp.lp_held(v_binding, 'ann@example.com'), 'held Co-Founder maybe_sent');
	update public.qorpera_company_mail_outbox set status = 'cancelled', attempt_count = 0 where id = v_mail;
	perform pg_temp.tl_is('5: and one nobody tried to send does not', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_waits uuid; v_other uuid := extensions.gen_random_uuid();
begin
	v_waits := pg_temp.lp_waits('a1', 'ann@example.com', jsonb_build_object('run_id', v_other, 'created_at', clock_timestamp() - interval '10 days'));
	perform pg_temp.tl_is('6: a letter that waits counts as long as it waits', pg_temp.lp_held(v_binding, 'ann@example.com'), 'held Co-Founder waits');
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answer = 'allow_once', answered_at = clock_timestamp() - interval '1 hour' where id = v_waits;
	perform pg_temp.tl_is('6: and with its yes, until it is out', pg_temp.lp_held(v_binding, 'ann@example.com'), 'held Co-Founder allowed');
	update public.qorpera_action_reviews set answered_at = clock_timestamp() - interval '3 days' where id = v_waits;
	perform pg_temp.tl_is('6: but not for ever, when nobody sends it', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
	update public.qorpera_action_reviews set answer = 'deny', answered_at = clock_timestamp() where id = v_waits;
	perform pg_temp.tl_is('6: nor after a no', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
	update public.qorpera_action_reviews set answer = null, answered_at = null, card_session_id = null where id = v_waits;
	perform pg_temp.tl_is('6: nor one that is on no card, so that nobody can answer it', pg_temp.lp_held(v_binding, 'ann@example.com'), 'goes');
	set local session_replication_role = origin;

	perform pg_temp.tl_pressed(pg_temp.lp_waits('a2', 'eve@example.com', jsonb_build_object('run_id', v_other)), v_other, 'eve@example.com');
	perform pg_temp.tl_is('6: and one that has gone out with its yes stands there once', pg_temp.lp_held(v_binding, 'eve@example.com'), 'held Co-Founder on_its_way');
	perform pg_temp.lp_waits('b1', 'bo@example.com');
	perform pg_temp.tl_pressed(pg_temp.lp_waits('b2', 'cy@example.com'), v_other, 'cy@example.com');
	perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', pg_temp.lp_waits('b3', 'di@example.com'), extensions.gen_random_uuid(), 'Your bike', 'We come on Thursday.'));
	perform pg_temp.tl_is('7: its own do not hold it: one that waits, one sent through a card, one a member corrected', concat_ws(' | ', pg_temp.lp_held(v_binding, 'bo@example.com'), pg_temp.lp_held(v_binding, 'cy@example.com'), pg_temp.lp_held(v_binding, 'di@example.com')), 'goes | goes | goes');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_mail uuid; v_colleague text;
begin
	perform pg_temp.lp_waits('c1', 'eve@example.com');
	perform pg_temp.tl_pressed(pg_temp.lp_waits('c2', 'flo@example.com'), extensions.gen_random_uuid(), 'flo@example.com');
	perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', pg_temp.lp_waits('c3', 'gus@example.com'), extensions.gen_random_uuid(), 'Your bike', 'We come on Thursday.'));
	perform pg_temp.tl_is('8: another thread''s are named after that thread, also when somebody else pressed send, and a member''s words after the member',
		(select string_agg(distinct listed.address || ' ' || letter.by_name || ' ' || (letter.thread_id = (pg_temp.tr_thread(1)).id)::text, ', ') from unnest(array['eve@example.com', 'flo@example.com', 'gus@example.com']) as listed(address) cross join lateral public.qorpera_letters_to(pg_temp.clp_company(), listed.address, clock_timestamp() - interval '1 hour', true) as letter),
		'eve@example.com Booking true, flo@example.com Booking true, gus@example.com Dana true');
	v_mail := pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'hal@example.com');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set run_id = null, call_id = null, staff_agent_id = null, member_user_id = pg_temp.cis_dana(), member_send_id = extensions.gen_random_uuid() where id = v_mail;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('8: a member who writes counts', pg_temp.lp_held(v_binding, 'hal@example.com'), 'held Dana on_its_way');
	select lower(account.email) into v_colleague from public.qorpera_profile_members as member join auth.users as account on account.id = member.user_id where member.profile_id = pg_temp.clp_company() and account.email is not null limit 1;
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), v_colleague);
	perform pg_temp.tl_is('8: a colleague is no customer', pg_temp.lp_held(v_binding, v_colleague), 'goes');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_mine uuid; v_before uuid; v_since uuid; v_letter uuid; v_reply jsonb;
begin
	v_before := pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com'); perform pg_temp.lp_moved(v_before, interval '3 hours');
	v_mine := pg_temp.tl_pressed(pg_temp.lp_waits('d1', 'ann@example.com'), extensions.gen_random_uuid(), 'ann@example.com'); perform pg_temp.lp_moved(v_mine, interval '2 hours');
	perform pg_temp.tl_answered('ann@example.com');
	select letter.delivery_id into v_letter from public.qorpera_mail_received as letter where letter.from_address = 'ann@example.com';
	set local session_replication_role = replica;
	update public.qorpera_mail_received set thread_id = (select mail.thread from public.qorpera_company_mail_outbox as mail where mail.id = v_mine), received_at = clock_timestamp() - interval '1 hour' where delivery_id = v_letter;
	set local session_replication_role = origin;
	v_reply := jsonb_build_object('inReplyTo', v_letter);
	perform pg_temp.tl_is('9: who wrote to this thread last gets its answer, whatever others wrote before', pg_temp.lp_held(v_binding, 'ann@example.com', null, v_reply), 'goes');
	perform pg_temp.tl_is('9: a new letter to them is held as any other', pg_temp.lp_held(v_binding, 'ann@example.com'), 'held Co-Founder on_its_way'); perform pg_temp.lp_forgets();
	v_since := pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com', 'We have answered');
	perform pg_temp.tl_is('9: not when somebody else has answered since', pg_temp.lp_held(v_binding, 'ann@example.com', null, v_reply), 'held Co-Founder on_its_way'); perform pg_temp.lp_forgets();
	set local session_replication_role = replica;
	delete from public.qorpera_company_mail_outbox where id = v_since;
	update public.qorpera_mail_received set thread_id = repeat('z', 43) where delivery_id = v_letter;
	perform pg_temp.tl_is('9: nor for a letter that was not written to this thread', pg_temp.lp_held(v_binding, 'ann@example.com', null, v_reply), 'held Co-Founder on_its_way'); perform pg_temp.lp_forgets();
	update public.qorpera_mail_received set thread_id = (select mail.thread from public.qorpera_company_mail_outbox as mail where mail.id = v_mine) where delivery_id = v_letter;
	set local session_replication_role = origin;
	perform pg_temp.tl_answered('ann@example.com');
	perform pg_temp.tl_is('9: nor for one they have written after since', pg_temp.lp_held(v_binding, 'ann@example.com', null, v_reply), 'held Co-Founder on_its_way');
	perform pg_temp.lp_moved(pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'bo@example.com'), interval '5 hours');
	perform pg_temp.tl_is('9: nor for somebody else than who wrote it', pg_temp.lp_held(v_binding, 'bo@example.com', null, v_reply), 'held Co-Founder on_its_way');
	perform pg_temp.tl_is('9: and nobody answers one that is not there', pg_temp.lp_held(v_binding, 'ann@example.com', null, '{"inReplyTo":"no such letter"}'), 'held Co-Founder on_its_way');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v jsonb; v_sent jsonb; v_rows integer;
begin
	perform pg_temp.tl_answered('ann@example.com');
	perform pg_temp.lp_moved(pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com'), interval '5 hours');
	v_rows := (select count(*) from public.qorpera_company_mail_outbox);
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's1', 'p_request', pg_temp.lp_request('ann@example.com')));
	perform pg_temp.base_assert(v ->> 'schema' = 'qorpera.agent-mail-held/v1' and v ->> 'says' like 'Co-Founder wrote to ann@example.com%' and v ->> 'runId' = v_binding ->> 'runId' and jsonb_array_length(v -> 'others') = 1 and (select count(*) from public.qorpera_company_mail_outbox) = v_rows, '10: the sending holds it as well, as an answer, and nothing is queued: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's2', 'p_request', pg_temp.lp_request('ann@example.com', repeat('a', 301))));
	perform pg_temp.base_assert(v ->> 'state' = '22023', '10: the sentence has its length: ' || v::text);
	v_sent := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's3', 'p_request', pg_temp.lp_request('ann@example.com', 'They offered a time, I have the price.')));
	perform pg_temp.base_assert(v_sent ->> 'schema' = 'qorpera.agent-mail/v1' and not v_sent ? 'meanwhile' and (select count(*) from public.qorpera_company_mail_outbox) = v_rows + 1, '10: it was told, so the next one goes: ' || v_sent::text);
	perform pg_temp.lp_forgets();
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's3', 'p_request', pg_temp.lp_request('ann@example.com', 'They offered a time, I have the price.')));
	perform pg_temp.base_assert(v ->> 'mailId' = v_sent ->> 'mailId' and not v ? 'already' and (select count(*) = 0 from public.qorpera_thread_letters_told), '10: the same call again is the letter it has sent, and held by nothing: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's5', 'p_request', pg_temp.lp_request('ann@example.com')));
	perform pg_temp.base_assert(v ->> 'mailId' = v_sent ->> 'mailId' and v #>> '{already,state}' = 'on_its_way' and (select count(*) = 0 from public.qorpera_thread_letters_told), '17: the same letter under a new call is that letter, whoever else has written: ' || v::text);
	v := pg_temp.lp_asks(v_binding, 'ann@example.com', 'I know of theirs.');
	perform pg_temp.base_assert(v -> 'held' = 'true' and v ->> 'says' like 'You have sent this very letter already, on % No second one was sent.' and v -> 'others' = '[]', '17: so it is told before anybody is asked: ' || v::text);
	insert into public.qorpera_thread_letters_told select (pg_temp.tr_thread()).id, 'ann@example.com', clock_timestamp();
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com', 'And one thing more');
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 's4', 'p_request', pg_temp.lp_request('ann@example.com', 'They offered a time, I have the price.', '{"text":"One more."}')));
	perform pg_temp.tl_is('11: within the hour it goes whatever has come, and the answer names it', v ->> 'schema' || ' ' || (v ->> 'meanwhile'), 'qorpera.agent-mail/v1 Meanwhile Co-Founder has written to ann@example.com too: "And one thing more".');
	perform pg_temp.base_assert((select told.told_at > mail.created_at from public.qorpera_thread_letters_told as told, public.qorpera_company_mail_outbox as mail where mail.subject = 'And one thing more'), '11: and that counts as told');
	update public.qorpera_thread_letters_told set told_at = told_at - interval '2 hours';
	perform pg_temp.tl_is('12: later it is told of what it has not heard yet', pg_temp.lp_held(v_binding, 'ann@example.com', 'I know.', '{"text":"Two more."}'), 'held Co-Founder on_its_way, Co-Founder on_its_way');
	update public.qorpera_thread_letters_told set told_at = told_at - interval '2 hours';
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set created_at = clock_timestamp() - interval '4 hours' where subject = 'And one thing more';
	set local session_replication_role = origin;
	perform pg_temp.tl_is('12: and not of what it has', pg_temp.lp_held(v_binding, 'ann@example.com', 'I know.', '{"text":"Two more."}'), 'goes Co-Founder on_its_way, Co-Founder on_its_way');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v jsonb;
begin
	perform pg_temp.tl_answered('ann@example.com');
	v_review := pg_temp.lp_reviews(v_binding, 'r1', pg_temp.lp_request('ann@example.com'));
	perform pg_temp.tl_is('13: where nobody else wrote a review is what it was', v_review.decision || ' ' || v_review.reason || ' ' || coalesce(v_review.action ->> 'details', 'none'), 'allow It answers them. none');
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com');
	v_review := pg_temp.lp_reviews(v_binding, 'r2', pg_temp.lp_request('ann@example.com', null, '{"text":"Two."}'), 'ask');
	perform pg_temp.base_assert(v_review.decision = 'deny' and v_review.card_session_id is null and v_review.reason like 'Co-Founder wrote to ann@example.com%say in knowsOf what you know of theirs and why yours is needed.', '13: no member is asked about a letter that is held: ' || v_review.decision || ' ' || v_review.reason);
	v_review := pg_temp.lp_reviews(v_binding, 'r3', pg_temp.lp_request('ann@example.com', ' They offered a time, I have the price. ', '{"text":"Two."}'), 'ask');
	perform pg_temp.base_assert(v_review.decision = 'ask' and v_review.card_session_id is not null and v_review.action #>> '{details,knows of it}' = 'They offered a time, I have the price.' and v_review.action #>> '{details,also wrote}' like 'Co-Founder, %: Your flat tyre', '13: with its sentence it goes on, and who decides reads both: ' || to_jsonb(v_review)::text);
	v_review := pg_temp.lp_reviews(v_binding, 'r4', pg_temp.lp_request('ann@example.com', null, '{"text":"Three."}'), 'deny');
	perform pg_temp.tl_is('13: a no keeps its own reason', v_review.reason, 'It answers them.');
	v_review := pg_temp.lp_reviews(v_binding, 'r5', jsonb_build_object('input', pg_temp.lp_request('ann@example.com')));
	perform pg_temp.tl_is('13: also when the call is wrapped', v_review.decision, 'deny');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_answer text;
begin
	v_review := pg_temp.lp_reviews(v_binding, 'y1', pg_temp.lp_request('new@example.com'));
	perform pg_temp.tl_is('16: the first letter to somebody waits on its card', v_review.decision || ' ' || (v_review.card_session_id is not null), 'ask true');
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'new@example.com');
	perform pg_temp.tr_over(v_binding);
	v_answer := pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)', v_review.id, extensions.gen_random_uuid()));
	perform pg_temp.tl_is('16: and a member''s yes sends it, whoever has written since', v_answer || ' ' || (select count(*) from public.qorpera_company_mail_outbox as mail where mail.run_id = (v_binding ->> 'runId')::uuid and mail.call_id = 'y1'), 'ok 1');
	perform pg_temp.tl_is('16: no note is left of it', (select count(*)::text from public.qorpera_thread_letters_told), '0');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v jsonb; v_role text; v_call text;
begin
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com');
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where number = 1;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('14: who is no thread is held by nothing', coalesce(public.qorpera_thread_letter_held((v_binding ->> 'runId')::uuid, pg_temp.lp_request('ann@example.com'))::text, 'nothing') || (select count(*) from public.qorpera_thread_letters_told), 'nothing0');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_letter_thread(public.qorpera_company_mail_outbox)', 'qorpera_letters_to(uuid,text,timestamptz,boolean)', 'qorpera_thread_letters_lock(uuid)', 'qorpera_thread_letter_held(uuid,jsonb)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '15: ' || v_role || ' may call ' || v_call); end loop;
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_thread_letter_asks(jsonb,jsonb)', 'execute') = (v_role = 'service_role'), '15: only the platform asks for a thread: ' || v_role);
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_thread_letters_told', 'select, insert, update, delete'), '15: ' || v_role || ' reaches the list');
	end loop;
	perform pg_temp.base_assert((select relrowsecurity from pg_class where oid = 'public.qorpera_thread_letters_told'::regclass), '15: and it has its guard');
end $$;
rollback;
