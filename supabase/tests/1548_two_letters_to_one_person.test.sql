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
create function pg_temp.lp_presses(p_review uuid, p_answer text default 'allow_once', p_user uuid default null) returns jsonb language plpgsql as $$
begin
	return pg_temp.cis_member(coalesce(p_user, pg_temp.cis_dana()), format('select public.qorpera_answer_action_review(%L, %L, %L, null, null, null)', p_review, extensions.gen_random_uuid(), p_answer));
exception when others then return jsonb_build_object('error', sqlerrm);
end $$;
create function pg_temp.lp_since(p_review uuid) returns text language plpgsql as $$
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	return (select coalesce(string_agg((other.value ->> 'by') || ' to ' || (other.value ->> 'to') || ' "' || (other.value ->> 'subject') || '" ' || (other.value ->> 'says'), ', ' order by other.place), 'none') from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value)
		cross join lateral jsonb_array_elements(letter.value -> 'othersSince') with ordinality as other(value, place) where letter.value ->> 'letterId' = p_review::text);
end $$;
-- WHY: the runtime reaches a call only through this door, and a call that is not on its list is refused there, however well it works when asked directly.
create function pg_temp.lp_runtime(p_binding jsonb, p_call text, p_args jsonb) returns jsonb language plpgsql as $$
declare v_token constant text := 'the-runner-holds-this-lease'; v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set lease_token_sha256 = encode(extensions.digest(convert_to(v_token, 'utf8'), 'sha256'), 'hex'), lease_expires_at = clock_timestamp() + interval '5 minutes' where id = (p_binding ->> 'jobId')::uuid;
	set local session_replication_role = origin;
	set local role anon;
	v := public.qorpera_native_host_call((p_binding ->> 'jobId')::uuid, v_token, p_call, jsonb_build_object('p_binding', p_binding) || p_args);
	reset role;
	return v;
exception when others then reset role; return jsonb_build_object('error', sqlerrm, 'state', sqlstate);
end $$;
savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_run constant uuid := extensions.gen_random_uuid(); v_mail uuid; v jsonb;
begin
	perform pg_temp.tl_is('1: nobody has written, so nothing is held', pg_temp.lp_asks(v_binding, 'ann@example.com')::text, '{"held": false, "says": null, "others": [], "schema": "qorpera.thread-letter/v1"}');
	v_mail := pg_temp.tl_pressed(null, v_run, 'ann@example.com');
	v := pg_temp.lp_asks(v_binding, 'Ann@Example.com');
	perform pg_temp.base_assert(v ->> 'held' = 'true' and v ->> 'says' ~ '^Nothing of yours was sent\. Co-Founder wrote to ann@example\.com, \d+ [A-Z][a-z]{2} \d\d:\d\d UTC: "Your flat tyre"\. Read that first\. If your letter is still needed, send it again and say in knowsOf what you know of theirs and why yours is needed\.$'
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
	perform pg_temp.base_assert(v ->> 'schema' = 'qorpera.agent-mail-held/v1' and v ->> 'says' like 'Nothing of yours was sent. Co-Founder wrote to ann@example.com%' and v ->> 'runId' = v_binding ->> 'runId' and jsonb_array_length(v -> 'others') = 1 and (select count(*) from public.qorpera_company_mail_outbox) = v_rows, '10: the sending holds it as well, as an answer, and nothing is queued: ' || v::text);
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
	perform pg_temp.base_assert(v_review.decision = 'deny' and v_review.card_session_id is null and v_review.reason like 'Nothing of yours was sent. Co-Founder wrote to ann@example.com%say in knowsOf what you know of theirs and why yours is needed.', '13: no member is asked about a letter that is held: ' || v_review.decision || ' ' || v_review.reason);
	v_review := pg_temp.lp_reviews(v_binding, 'r3', pg_temp.lp_request('ann@example.com', ' They offered a time, I have the price. ', '{"text":"Two."}'), 'ask');
	perform pg_temp.base_assert(v_review.decision = 'ask' and v_review.card_session_id is not null and v_review.action #>> '{details,knows of it}' = 'They offered a time, I have the price.' and v_review.action #>> '{details,also wrote}' like 'Co-Founder, %: Your flat tyre', '13: with its sentence it goes on, and who decides reads both: ' || to_jsonb(v_review)::text);
	v_review := pg_temp.lp_reviews(v_binding, 'r4', pg_temp.lp_request('ann@example.com', null, '{"text":"Three."}'), 'deny');
	perform pg_temp.tl_is('13: a no keeps its own reason', v_review.reason, 'It answers them.');
	v_review := pg_temp.lp_reviews(v_binding, 'r5', jsonb_build_object('input', pg_temp.lp_request('ann@example.com')));
	perform pg_temp.tl_is('13: also when the call is wrapped', v_review.decision, 'deny');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_second public.qorpera_action_reviews; v jsonb; v_last bigint; v_news text; v_at timestamptz; v_other uuid;
begin
	perform pg_temp.lp_moved(pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'old@example.com'), interval '1 hour');
	v_review := pg_temp.lp_reviews(v_binding, 'y1', pg_temp.lp_request('new@example.com', null, '{"cc":["cy@example.com"]}'));
	v_second := pg_temp.lp_reviews(v_binding, 'y2', pg_temp.lp_request('di@example.com'));
	perform pg_temp.tl_is('16: the first letter to somebody waits on its card', v_review.decision || ' ' || (v_review.card_session_id is not null), 'ask true');
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.lp_moved(pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'new@example.com', 'Long ago'), interval '1 hour');
	perform pg_temp.tl_is('16: nobody has written since', pg_temp.lp_since(v_review.id), 'none');
	perform pg_temp.lp_waits('y3', 'new@example.com', jsonb_build_object('run_id', extensions.gen_random_uuid()));
	perform pg_temp.tl_is('16: what waits itself is no news', pg_temp.lp_since(v_review.id), 'none');
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'cy@example.com', 'Your lamp');
	perform pg_temp.tl_is('16: somebody else here writes to one of them, and the page of letters shows it with the waiting one', pg_temp.lp_since(v_review.id) || ' | ' || pg_temp.lp_since(v_second.id), 'Co-Founder to cy@example.com "Your lamp" We come on Wednesday. | none');

	v_last := pg_temp.tr_last();
	perform public.qorpera_thread_questions_pass(clock_timestamp()); perform public.qorpera_thread_questions_pass(clock_timestamp());
	select string_agg(entry.says || case when entry.wakes then '!' else '' end, ' // ') into v_news from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last;
	perform pg_temp.base_assert(v_news ~ '^While your letter to new@example\.com, cy@example\.com, "A time for your bike" waits for a yes: Co-Founder wrote to cy@example\.com, \d+ [A-Z][a-z]{2} \d\d:\d\d UTC: "Your lamp"\.$', '17: the thread reads of it once, and is not woken: ' || coalesce(v_news, 'nothing'));

	v := pg_temp.lp_presses(v_review.id);
	perform pg_temp.base_assert(v ->> 'reviewId' = v_review.id::text and v -> 'answer' = 'null' and v #>> '{others,0,subject}' = 'Your lamp' and jsonb_array_length(v -> 'others') = 1
		and v ->> 'says' ~ '^Not sent yet\. Since this letter waits, somebody else here has written to them\. Co-Founder wrote to cy@example\.com, .* UTC: "Your lamp"\. Say yes again if it is to go all the same\.$', '18: a yes waits once, with the news: ' || v::text);
	perform pg_temp.base_assert((select review.answer is null from public.qorpera_action_reviews as review where review.id = v_review.id) and not exists (select 1 from public.qorpera_company_mail_outbox as mail where mail.call_id = 'y1')
		and not exists (select 1 from public.qorpera_session_inputs as input where input.body ->> 'interactionId' = v_review.id::text), '18: nothing has gone, and the card waits');
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'new@example.com', 'And your bell');
	v := pg_temp.lp_presses(v_review.id);
	perform pg_temp.base_assert(v -> 'answer' = 'null' and v #>> '{others,0,subject}' = 'And your bell' and jsonb_array_length(v -> 'others') = 2, '18: what came in between is news again: ' || v::text);
	perform pg_temp.tl_is('18: the next one sends it', pg_temp.lp_presses(v_review.id) ->> 'answer', 'allow_once');
	perform pg_temp.tl_is('18: once', (select count(*)::text from public.qorpera_company_mail_outbox as mail where mail.run_id = (v_binding ->> 'runId')::uuid and mail.call_id = 'y1'), '1');
	perform pg_temp.tl_is('18: no note for the thread''s own tries is left of it', (select count(*)::text from public.qorpera_thread_letters_told), '0');

	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'di@example.com', 'Your lamp');
	select max(mail.created_at) into v_at from public.qorpera_company_mail_outbox as mail where 'di@example.com' = any (mail.recipients_to);
	select member.user_id into v_other from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() limit 1;
	perform pg_temp.tl_is('19: only who may answer says what they have seen', pg_temp.cis_member_error(v_other, format('select to_jsonb(public.qorpera_letter_others_seen(%L, %L)::text)', v_second.id, v_at)), 'P0002 There is no such letter');
	perform pg_temp.cis_member_error(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_letter_others_seen(%L, %L)::text)', v_second.id, clock_timestamp() + interval '1 day'));
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_letter_others_shown as shown where shown.review_id = v_second.id), '19: and nobody has seen what is still to come');
	perform pg_temp.tl_is('19: who has seen it on the page', pg_temp.cis_member_error(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_letter_others_seen(%L, %L)::text)', v_second.id, v_at)), 'ok');
	perform pg_temp.cis_member_error(pg_temp.cis_dana(), format('select to_jsonb(public.qorpera_letter_others_seen(%L, %L)::text)', v_second.id, v_at - interval '1 hour'));
	perform pg_temp.tl_is('19: says yes once', pg_temp.lp_presses(v_second.id) ->> 'answer', 'allow_once');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_no public.qorpera_action_reviews; v_changed public.qorpera_action_reviews; v_ordinary public.qorpera_action_reviews; v_own public.qorpera_action_reviews;
begin
	v_no := pg_temp.lp_reviews(v_binding, 'z1', pg_temp.lp_request('no@example.com')); v_changed := pg_temp.lp_reviews(v_binding, 'z2', pg_temp.lp_request('own@example.com')); v_ordinary := pg_temp.lp_reviews(v_binding, 'z3', pg_temp.lp_request('or@example.com'));
	v_own := pg_temp.lp_reviews(v_binding, 'z4', pg_temp.lp_request('no@example.com', null, '{"text":"Two."}'));
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'no@example.com'); perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'own@example.com'); perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'or@example.com');
	perform pg_temp.tl_is('20: a no never waits', pg_temp.lp_presses(v_no.id, 'deny') ->> 'answer', 'deny');
	perform pg_temp.tl_is('20: nor do a member''s own words', pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_send_letter_corrected(%L, %L, ''Your bike'', ''We come.'')', v_changed.id, extensions.gen_random_uuid())), 'ok');
	delete from public.qorpera_company_mail_outbox as mail where 'no@example.com' = any (mail.recipients_to);
	perform pg_temp.tl_pressed(pg_temp.lp_waits('z5', 'no@example.com', jsonb_build_object('run_id', v_binding ->> 'runId')), extensions.gen_random_uuid(), 'no@example.com');
	perform pg_temp.tl_is('20: nor is the thread''s own letter news', pg_temp.lp_since(v_own.id), 'none');
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where number = 1;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('20: and a card that is no thread''s answers as ever', pg_temp.lp_since(v_ordinary.id) || ' ' || (pg_temp.lp_presses(v_ordinary.id) ->> 'answer'), 'none allow_once');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_two uuid[]; v_at timestamptz;
begin
	select array_agg(member.user_id) into v_two from (select member.user_id from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() order by member.user_id limit 2) as member;
	set local session_replication_role = replica;
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = any (v_two);
	set local session_replication_role = origin;
	v_review := pg_temp.lp_reviews(v_binding, 'w1', pg_temp.lp_request('new@example.com'));
	update public.qorpera_action_reviews set approver_scope = 'owners_admins', approver_user_id = null where id = v_review.id;
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'new@example.com', 'Your lamp');
	perform pg_temp.tl_is('22: of two who may answer the first hears the news', pg_temp.lp_presses(v_review.id, 'allow_once', v_two[1]) #>> '{others,0,subject}', 'Your lamp');
	perform pg_temp.tl_is('22: and the second hears it as well, and sends nothing unknowing', pg_temp.lp_presses(v_review.id, 'allow_once', v_two[2]) #>> '{others,0,subject}', 'Your lamp');
	perform pg_temp.tl_is('22: the first is not asked again', pg_temp.lp_presses(v_review.id, 'allow_once', v_two[1]) ->> 'answer', 'allow_once');
	v_review := pg_temp.lp_reviews(v_binding, 'w2', pg_temp.lp_request('two@example.com'));
	update public.qorpera_action_reviews set approver_scope = 'owners_admins', approver_user_id = null where id = v_review.id;
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'two@example.com', 'Your lamp');
	select max(mail.created_at) into v_at from public.qorpera_company_mail_outbox as mail where 'two@example.com' = any (mail.recipients_to);
	perform pg_temp.tl_is('22: what the page showed to one', pg_temp.cis_member_error(v_two[1], format('select to_jsonb(public.qorpera_letter_others_seen(%L, %L)::text)', v_review.id, v_at)), 'ok');
	perform pg_temp.tl_is('22: it did not show to the other', pg_temp.lp_presses(v_review.id, 'allow_once', v_two[2]) #>> '{others,0,subject}', 'Your lamp');
	perform pg_temp.tl_is('22: but to that one', pg_temp.lp_presses(v_review.id, 'allow_once', v_two[1]) ->> 'answer', 'allow_once');
end $$;
rollback to savepoint lp_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v jsonb; v_missing text;
begin
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'ann@example.com');
	v := pg_temp.lp_runtime(v_binding, 'qorpera_thread_letter_asks', jsonb_build_object('p_request', pg_temp.lp_request('ann@example.com')));
	perform pg_temp.base_assert(v ->> 'schema' = 'qorpera.thread-letter/v1' and v -> 'held' = 'true' and v ->> 'says' like 'Nothing of yours was sent. Co-Founder wrote to ann@example.com%', '21: the runtime asks it through its own door: ' || v::text);
	select string_agg(call.proname, ', ' order by call.proname) into v_missing from pg_proc as call where call.pronamespace = 'public'::regnamespace and call.proname like 'qorpera\_thread\_%' and pg_get_function_identity_arguments(call.oid) like 'p_binding jsonb%'
		and has_function_privilege('service_role', call.oid, 'execute') and not exists (select 1 from public.qorpera_native_host_calls as listed where listed.name = call.proname);
	perform pg_temp.tl_is('21: and every other call a thread''s round can make is on its list', v_missing, null);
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
		foreach v_call in array array['qorpera_letter_thread(public.qorpera_company_mail_outbox)', 'qorpera_letters_to(uuid,text,timestamptz,boolean)', 'qorpera_thread_letters_lock(uuid)', 'qorpera_thread_letter_held(uuid,jsonb)', 'qorpera_letter_others(public.qorpera_action_reviews)', 'qorpera_letter_others_say(jsonb)', 'qorpera_letter_yes_waits(public.qorpera_action_reviews)', 'qorpera_letter_others_pass()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '15: ' || v_role || ' may call ' || v_call); end loop;
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_letter_others_seen(uuid,timestamptz)', 'execute') = (v_role = 'authenticated'), '15: only a member says what they have seen: ' || v_role);
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_thread_letter_asks(jsonb,jsonb)', 'execute') = (v_role = 'service_role'), '15: only the platform asks for a thread: ' || v_role);
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_thread_letters_told', 'select, insert, update, delete') and not has_table_privilege(v_role, 'public.qorpera_letter_others_shown', 'select, insert, update, delete'), '15: ' || v_role || ' reaches the lists');
	end loop;
	perform pg_temp.base_assert((select relrowsecurity from pg_class where oid = 'public.qorpera_thread_letters_told'::regclass), '15: and it has its guard');
end $$;
rollback;
