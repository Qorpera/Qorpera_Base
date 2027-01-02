-- @fixture 1547_a_threads_letters.test.sql until "savepoint tl_ready;"
create function pg_temp.qc_call(p_to text, p_subject text default 'A time for your bike') returns jsonb language sql as $$
	select jsonb_build_object('from', 'hello', 'to', jsonb_build_array(p_to), 'subject', p_subject, 'text', 'Hello.')
$$;
create function pg_temp.qc_sha(p_call jsonb) returns text language sql as $$ select encode(extensions.digest(p_call::text, 'sha256'), 'hex') $$;
-- WHY: the review comes about as it does for the runtime, and not by a row written here. That nobody could say yes was hidden by such a row.
create function pg_temp.qc_asks(p_binding jsonb, p_id text, p_call jsonb, p_decision text default 'allow', p_built_in text default 'none', p_rules jsonb default '[]') returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews;
begin
	v := pg_temp.tr_calls(p_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', jsonb_build_object('callId', p_id, 'tool', 'send_mail', 'effect', 'external', 'argumentSha256', pg_temp.qc_sha(p_call),
		'action', jsonb_build_object('title', 'Send an email', 'arguments', p_call::text), 'decision', p_decision, 'ruleIds', p_rules, 'builtIn', p_built_in, 'reason', 'It is asked for.', 'proposedRule', null, 'reviewerModel', 'm')));
	perform pg_temp.base_assert(v ->> 'error' is null, 'the review is recorded: ' || v::text);
	if (select review.decision from public.qorpera_action_reviews as review where review.run_id = (p_binding ->> 'runId')::uuid and review.call_id = p_id) = 'ask' then
		v := pg_temp.tr_calls(p_binding, 'qorpera_await_action_review', jsonb_build_object('p_review_id', (select review.id from public.qorpera_action_reviews as review where review.run_id = (p_binding ->> 'runId')::uuid and review.call_id = p_id), 'p_park', true, 'p_leaving', false));
		perform pg_temp.base_assert(v ->> 'state' = 'parked', 'the run does not wait for the answer: ' || v::text); end if;
	select review.* into strict v_review from public.qorpera_action_reviews as review where review.run_id = (p_binding ->> 'runId')::uuid and review.call_id = p_id;
	return v_review;
end $$;
create function pg_temp.qc_answers(p_review uuid, p_answer text, p_user uuid default null, p_input uuid default null, p_words text default null) returns text language plpgsql as $$
declare v text := pg_temp.cis_member_error(coalesce(p_user, pg_temp.cis_dana()), format('select public.qorpera_answer_action_review(%L, %L, %L, %L, null, null)', p_review, coalesce(p_input, extensions.gen_random_uuid()), p_answer, p_words));
begin
	perform pg_temp.tr_committed();
	return v;
end $$;
create function pg_temp.qc_page(p_review uuid) returns jsonb language plpgsql as $$
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	return (select letter.value from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'letterId' = p_review::text);
end $$;
create function pg_temp.qc_word(p_after bigint) returns text language sql as $$
	select coalesce(string_agg(entry.from_name || case when entry.wakes then '!' else '' end || ': ' || entry.says, ' // ' order by entry.seq), 'none') from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > p_after and entry.from_kind = 'member'
$$;
create function pg_temp.qc_rounds(p_binding jsonb, p_most integer) returns integer language plpgsql as $$
declare v_binding jsonb := p_binding; v_i integer;
begin
	for v_i in 1 .. p_most loop
		perform pg_temp.tr_pass();
		if (pg_temp.tr_thread()).state <> 'at_work' or (pg_temp.tr_thread()).rests_until = 'infinity' then return v_i; end if;
		update public.qorpera_threads set rests_until = null where number = 1;
		v_binding := pg_temp.tr_starts();
		perform pg_temp.tr_over(v_binding, 'The letter still waits.');
	end loop;
	return p_most;
end $$;
create function pg_temp.qc_other(p_binding jsonb, p_id text, p_call jsonb, p_park boolean default true) returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews;
begin
	v := pg_temp.tr_calls(p_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', jsonb_build_object('callId', p_id, 'tool', 'manage_mail', 'effect', 'external', 'argumentSha256', pg_temp.qc_sha(p_call),
		'action', jsonb_build_object('title', 'Archive email', 'arguments', p_call::text), 'decision', 'ask', 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'It is not clear.', 'proposedRule', null, 'reviewerModel', 'm')));
	perform pg_temp.base_assert(v ->> 'error' is null, 'the review is recorded: ' || v::text);
	select review.* into strict v_review from public.qorpera_action_reviews as review where review.run_id = (p_binding ->> 'runId')::uuid and review.call_id = p_id;
	if p_park then
		v := pg_temp.tr_calls(p_binding, 'qorpera_await_action_review', jsonb_build_object('p_review_id', v_review.id, 'p_park', true, 'p_leaving', false));
		perform pg_temp.base_assert(v ->> 'state' = 'parked', 'the run does not wait for the answer: ' || v::text); end if;
	return v_review;
end $$;
create function pg_temp.qc_resend(p_to text) returns text language sql as $$
	select string_agg((letter.value ->> 'state') || ' ' || coalesce(letter.value ->> 'resend', '-'), ', ') from jsonb_array_elements(public.qorpera_thread_sent_letters(pg_temp.tr_thread(), 8)) as letter(value) where letter.value #>> '{to,0}' = p_to
$$;
create function pg_temp.qc_pause(p_on boolean) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	delete from public.qorpera_company_execution_pauses where profile_id = pg_temp.clp_company();
	if p_on then insert into public.qorpera_company_execution_pauses select (jsonb_populate_record(null::public.qorpera_company_execution_pauses, jsonb_build_object('profile_id', pg_temp.clp_company(), 'paused_by_user_id', pg_temp.cis_dana(), 'paused_at', clock_timestamp(), 'created_at', clock_timestamp()))).*; end if;
	set local session_replication_role = origin;
end $$;
create function pg_temp.qc_begins(p_binding jsonb, p_tool text, p_call jsonb) returns text language sql as $$
	select pg_temp.tr_calls(p_binding, 'qorpera_begin_action_review', jsonb_build_object('p_call', jsonb_build_object('tool', p_tool, 'argumentSha256', pg_temp.qc_sha(p_call)))) ->> 'state'
$$;
create function pg_temp.qc_mails(p_to text) returns text language sql as $$ select count(*)::text from public.qorpera_company_mail_outbox as mail where p_to = any (mail.recipients_to) $$;
create function pg_temp.qc_woken() returns text language sql as $$ select count(*)::text from public.qorpera_wake_occurrences as wake where wake.source_kind = 'room' and wake.status = 'queued' and wake.staff_agent_id = pg_temp.cis_agent() $$;
create function pg_temp.qc_given(p_review uuid, p_ago interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answered_at = clock_timestamp() - p_ago where id = p_review;
	set local session_replication_role = origin;
end $$;
create function pg_temp.qc_card(p_review uuid) returns jsonb language sql as $$ select public.qorpera_action_review_card(review) -> 'details' from public.qorpera_action_reviews as review where review.id = p_review $$;
create function pg_temp.qc_mail_on(p_on boolean) returns void language plpgsql as $$
begin
	execute format('create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '''' as ''select %s''', p_on::text);
end $$;
select pg_temp.qc_mail_on(true);
create function pg_temp.qc_sends(p_binding jsonb, p_id text, p_call jsonb) returns jsonb language sql as $$ select pg_temp.tr_calls(p_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', p_id, 'p_request', p_call)) $$;
create function pg_temp.qc_status(p_to text, p_status text, p_attempts integer, p_ago interval default '1 hour') returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = p_status, attempt_count = p_attempts, created_at = clock_timestamp() - p_ago, last_error = case when p_status = 'failed' then 'Invalid `to` field' end where p_to = any (recipients_to);
	set local session_replication_role = origin;
end $$;
create function pg_temp.qc_agrees(p_binding jsonb, p_key text, p_with jsonb, p_more jsonb default '{}') returns integer language plpgsql as $$
declare v jsonb := pg_temp.tr_calls(p_binding, 'qorpera_thread_agrees', jsonb_build_object('p_agreement', jsonb_build_object('key', p_key, 'what', 'Fetch the bike ' || p_key || '.', 'day', to_char(current_date + 5, 'YYYY-MM-DD'), 'time', '10:00', 'with', p_with, 'said', '[{"by":"Kim","says":"Yes, that is fine."}]'::jsonb) || p_more));
begin
	perform pg_temp.base_assert(v ->> 'agreement' is not null, 'it is agreed: ' || v::text);
	return (v ->> 'agreement')::integer;
end $$;
create function pg_temp.qc_takes(p_number integer, p_answer text) returns text language sql as $$
	select pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_answer_agreement(%L, %s, %L)', known.id, known.version, p_answer)) from public.qorpera_agreements as known where known.profile_id = pg_temp.clp_company() and known.number = p_number
$$;
create function pg_temp.qc_promised(p_review uuid) returns text language sql as $$
	select coalesce(string_agg(agreement.number::text, ',' order by agreement.number), 'none') from public.qorpera_letter_promises as promise join public.qorpera_agreements as agreement on agreement.id = promise.agreement_id where promise.review_id = p_review
$$;
create function pg_temp.qc_same(p_binding jsonb, p_call jsonb, p_about text[]) returns text language sql as $$
	select string_agg((public.qorpera_thread_letter_already((p_binding ->> 'runId')::uuid, public.qorpera_mail_call_recipients(p_call::text), p_call || jsonb_strip_nulls(jsonb_build_object('inReplyTo', asked.about))) is not null)::text, ' ' order by asked.place) from unnest(p_about) with ordinality as asked(about, place)
$$;
savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_call constant jsonb := pg_temp.qc_call('new@example.com'); v_review public.qorpera_action_reviews; v_mail public.qorpera_company_mail_outbox; v_input uuid; v jsonb; v_other uuid; v_last bigint;
begin
	v_review := pg_temp.qc_asks(v_binding, 'q1', v_call);
	perform pg_temp.base_assert(v_review.decision = 'ask' and v_review.card_session_id = (select room.session_id from public.qorpera_company_rooms as room where room.profile_id = pg_temp.clp_company() and room.bound_staff_agent_id = pg_temp.cis_agent() and room.status = 'active'),
		'1: the first letter to somebody waits on a card in the conversation of the agent: ' || to_jsonb(v_review)::text);
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_session_events as event where event.session_id = v_review.card_session_id and event.body::text like '%authorization_request%' and event.body::text like '%' || v_review.id || '%'), '1: and stands there to be read');
	v := pg_temp.qc_page(v_review.id);
	perform pg_temp.base_assert(v ->> 'state' = 'waits' and v ->> 'answerIn' = v_review.card_session_id::text and v ->> 'mayCorrect' = 'true', '1: the page of letters leads there: ' || v::text);
	perform pg_temp.tr_over(v_binding);

	select member.user_id into v_other from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role in ('owner', 'admin', 'contributor') limit 1;
	perform pg_temp.base_assert(pg_temp.qc_answers(v_review.id, 'allow_once', v_other) like '42501%', '2: who may answer is as it was: the member it waits for');
	v_last := pg_temp.tr_last(); v_input := extensions.gen_random_uuid();
	perform pg_temp.tl_is('2: that member says yes, and the letter is on its way', pg_temp.qc_answers(v_review.id, 'allow_once', null, v_input) || ' ' || pg_temp.tl_list(), 'ok new@example.com "A time for your bike" on_its_way');
	perform pg_temp.tl_is('2: the thread hears it, without being woken', pg_temp.qc_word(v_last), 'Dana: Yes to your letter to new@example.com, "A time for your bike". It is on its way, word for word as you wrote it. Do not send it again.');
	select mail.* into strict v_mail from public.qorpera_company_mail_outbox as mail where mail.recipients_to = array['new@example.com'];
	perform pg_temp.base_assert(v_mail.subject = v_call ->> 'subject' and v_mail.body like 'Hello.' || E'\n\n' || 'Written and sent by %, an AI agent working for %.' and v_mail.run_id = (v_binding ->> 'runId')::uuid and v_mail.call_id = 'q1' and v_mail.status = 'pending' and v_mail.staff_agent_id = pg_temp.cis_agent() and v_mail.member_user_id is null,
		'3: exactly the letter that was shown, as the thread''s: ' || to_jsonb(v_mail)::text);
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_wake_occurrences as wake where wake.source_kind = 'room' and wake.status = 'queued') and (pg_temp.tr_thread()).due is null, '3: and nobody is set to work by it, and no plan pays');
	perform pg_temp.base_assert((select review.consumed_run_id = review.run_id and review.woken_at is null from public.qorpera_action_reviews as review where review.id = v_review.id), '3: the yes is used up');
	perform pg_temp.tl_is('4: the same press again', pg_temp.qc_answers(v_review.id, 'allow_once', null, v_input) || ' ' || pg_temp.qc_answers(v_review.id, 'allow_once'), 'ok 55000 This approval is already answered');
	perform pg_temp.tl_is('4: sends no second one', pg_temp.qc_mails('new@example.com'), '1');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_no public.qorpera_action_reviews; v_own public.qorpera_action_reviews; v_last bigint; v_words text;
begin
	v_no := pg_temp.qc_asks(v_binding, 'n1', pg_temp.qc_call('no@example.com', 'One'));
	v_own := pg_temp.qc_asks(v_binding, 'n2', pg_temp.qc_call('own@example.com', 'Two'));
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('5: a no is heard, and wakes', pg_temp.qc_answers(v_no.id, 'deny', null, null, ' We have called them. ') || ' ' || pg_temp.qc_word(v_last), 'ok Dana!: No to your letter to no@example.com, "One". It does not go ahead. Do not ask for the same again.' || E'\n\n' || 'We have called them.');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_wake_occurrences as wake where wake.source_kind = 'room' and wake.status = 'queued'), '5: nobody else is set to work by a no');
	perform pg_temp.tl_is('5: and the letter is none of its letters', pg_temp.tl_list(), 'own@example.com "Two" waits');
	perform pg_temp.tr_pass();
	perform pg_temp.tl_is('5: so a round begins, and is offered it', (pg_temp.tr_thread()).due, 'words');
	v_last := pg_temp.tr_last();
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, ''Your bike'', ''We come on Thursday.'')', v_own.id, extensions.gen_random_uuid()));
	v_words := pg_temp.qc_word(v_last);
	perform pg_temp.base_assert(v_words like 'Dana!: I changed your letter to own@example.com and am sending it myself.%' and v_words not like '%No to%', '6: a member may correct it and send it, and says so once: ' || v_words);
	perform pg_temp.tl_is('6: with the words that go out', pg_temp.tl_list(), 'own@example.com "Your bike" on_its_way by Dana');
	perform pg_temp.tl_is('20: a letter on its way is nobody''s question', pg_temp.qc_resend('own@example.com'), 'on_its_way -');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 1, last_error = 'Invalid `to` field' where 'own@example.com' = any (recipients_to);
	perform pg_temp.tl_is('20: one that did not go out waits for the member', pg_temp.qc_resend('own@example.com'), 'not_sent waits');
	update public.qorpera_company_mail_outbox set attempt_count = 8 where 'own@example.com' = any (recipients_to);
	update public.qorpera_letter_corrections set left_at = clock_timestamp();
	perform pg_temp.tl_is('20: until the member leaves it, also when it may have', pg_temp.qc_resend('own@example.com'), 'maybe_sent left');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_rounds integer; v_now record; v_says text;
begin
	v_review := pg_temp.qc_asks(v_binding, 'w1', pg_temp.qc_call('new@example.com'));
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	v_now := public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'needs_you' and v_now.why like 'Waits for a yes: your letter to new@example.com, "A time for your bike" since % UTC.', '7: while nobody answers the thread says what it waits for: ' || v_now.now || ' ' || v_now.why);
	select entry.says into v_says from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.kind = 'round_ended' order by entry.seq desc limit 1;
	perform pg_temp.base_assert(v_says like '%Waits for a yes: your letter to new@example.com%' and v_says like '%All other work toward your goal needs no yes and is welcome%', '7: and is told to go on with something else: ' || v_says);
	v_rounds := pg_temp.qc_rounds(v_binding, 6);
	v_now := public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert((pg_temp.tr_thread()).state = 'at_work' and (pg_temp.tr_thread()).empty = 0 and (pg_temp.tr_thread()).rests_until = 'infinity' and v_rounds = 3 and v_now.now = 'needs_you' and v_now.why like '%It stands until somebody has answered.',
		'8: after three rounds without anything else it stands still, and is not taken back for it: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tl_is('8: days later it still waits', pg_temp.tl_list(), 'new@example.com "A time for your bike" waits');
	perform pg_temp.tl_is('9: the yes sets it free', pg_temp.qc_answers(v_review.id, 'allow_once') || ' ' || coalesce((pg_temp.tr_thread()).rests_until::text, 'no rest') || ' ' || (pg_temp.tr_thread()).waited, 'ok no rest 0');
	perform pg_temp.tl_is('9: and nothing waits any more', coalesce(public.qorpera_thread_waits_for((pg_temp.tr_thread()).id), 'nothing'), 'nothing');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is not null, '9: and it goes on: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews;
begin
	v_review := pg_temp.qc_asks(v_binding, 'm1', pg_temp.qc_call('new@example.com'));
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'One can book a time.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I booked one.');
	perform pg_temp.tr_pass();
	perform pg_temp.tl_is('10: meanwhile other work counts as it always does', (pg_temp.tr_round()).ended_as || ' ' || (pg_temp.tr_thread()).waited, 'moved 0');
	perform pg_temp.base_assert(public.qorpera_thread_waits_for((pg_temp.tr_thread()).id) ~ '^Waits for a yes: your letter to new@example\.com, "A time for your bike" since [^;]+; "Work 2" since [^;]+\.$', '10: and both are named, the older first: ' || public.qorpera_thread_waits_for((pg_temp.tr_thread()).id));
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_owner uuid; v_kinds text; v_rule constant uuid := extensions.gen_random_uuid(); v_answered uuid;
begin
	select member.user_id into v_owner from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.role = 'owner' limit 1;
	perform pg_temp.tl_answered('known@example.com');
	-- WHY: such a company keeps its rules as files, and how one gets from there into the table is no part of a letter's way.
	set local session_replication_role = replica;
	insert into public.qorpera_review_rules select (jsonb_populate_record(null::public.qorpera_review_rules, jsonb_build_object('id', v_rule, 'profile_id', pg_temp.clp_company(), 'scope', 'company', 'when_text', 'Letters about prices', 'outcome', 'ask_first',
		'created_via', 'settings', 'created_by_user_id', v_owner, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	set local session_replication_role = origin;
	select string_agg(kind.name || ' ' || (kind.review).decision || ' ' || coalesce((kind.review).approver_scope, 'nobody') || ' ' || ((kind.review).card_session_id is not null), ', ' order by kind.place) into v_kinds from (values
		(1, 'nobody knows them', pg_temp.qc_asks(v_binding, 'k1', pg_temp.qc_call('new@example.com'))),
		(2, 'a doubt', pg_temp.qc_asks(v_binding, 'k2', pg_temp.qc_call('known@example.com', 'Two'), 'ask')),
		(3, 'a rule of the company', pg_temp.qc_asks(v_binding, 'k3', pg_temp.qc_call('known@example.com', 'Three'), 'allow', 'none', jsonb_build_array(v_rule))),
		(4, 'money', pg_temp.qc_asks(v_binding, 'k4', pg_temp.qc_call('known@example.com', 'Four'), 'allow', 'money')),
		(5, 'nothing', pg_temp.qc_asks(v_binding, 'k5', pg_temp.qc_call('known@example.com', 'Five')))) as kind(place, name, review);
	perform pg_temp.tl_is('11: each kind of question gets its card, and who may answer is as everywhere', v_kinds,
		'nobody knows them ask member true, a doubt ask member true, a rule of the company ask owners_admins true, money ask owners_admins true, nothing allow nobody false');
	perform pg_temp.base_assert(public.qorpera_thread_waits_for((pg_temp.tr_thread()).id) like '%"Four"%' and public.qorpera_thread_waits_for((pg_temp.tr_thread()).id) not like '%"Five"%', '11: and only what needs a yes waits for one: ' || public.qorpera_thread_waits_for((pg_temp.tr_thread()).id));
	v_answered := (pg_temp.qc_asks(v_binding, 'k6', pg_temp.qc_call('known@example.com', 'Six'), 'ask')).id;
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tl_is('11: an owner answers what is the company''s, and needs no plan of their own for it', (select string_agg(pg_temp.qc_answers(review.id, case review.call_id when 'k3' then 'deny' else 'allow_once' end, v_owner), ' ') from public.qorpera_action_reviews as review where review.call_id in ('k3', 'k4')), 'ok ok');
	perform pg_temp.base_assert(pg_temp.tl_list() like '%"Four" on_its_way%', '11: and the letter goes: ' || pg_temp.tl_list());

	select review.* into strict v_review from public.qorpera_action_reviews as review where review.call_id = 'k1';
	perform pg_temp.base_assert(pg_temp.qc_answers(v_review.id, 'allow_once', v_owner) like '42501%', '12: as long as the one who pays can answer, nobody does for them');
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.base_assert((select review.approver_user_id = pg_temp.cis_dana() from public.qorpera_action_reviews as review where review.id = v_review.id), '12: and the pass leaves it with them');
	perform pg_temp.tl_is('12: they answer one themselves', pg_temp.qc_answers(v_answered, 'deny'), 'ok');
	update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.tl_is('12: who may only read now cannot, so an owner can', pg_temp.qc_answers(v_review.id, 'allow_once', v_owner), 'ok');
	perform pg_temp.base_assert((select review.approver_user_id = pg_temp.cis_dana() and review.approver_scope = 'member' from public.qorpera_action_reviews as review where review.id = v_answered), '12: and what they have answered stays theirs');
	delete from public.qorpera_profile_members where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.tl_is('12: and when they have left', (select pg_temp.qc_answers(review.id, 'deny', v_owner) from public.qorpera_action_reviews as review where review.call_id = 'k2'), 'ok');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_call constant jsonb := '{"action":"archive","mail":"x"}'; v_no_call constant jsonb := '{"action":"archive","mail":"y"}'; v_held_call constant jsonb := '{"action":"archive","mail":"z"}';
	v_review public.qorpera_action_reviews; v_no public.qorpera_action_reviews; v_held public.qorpera_action_reviews; v_last bigint; v jsonb; v_payer uuid; v_mails bigint;
begin
	select run.requested_by_user_id into v_payer from public.qorpera_execution_runs as run where run.id = (v_binding ->> 'runId')::uuid;
	v_mails := (select count(*) from public.qorpera_company_mail_outbox);
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People come back a second time.', 'Coming back', null);
	v_held := pg_temp.qc_other(v_binding, 'o3', v_held_call, false);
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('14: a yes while the call still waits goes to that call, and wakes nobody', pg_temp.qc_answers(v_held.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last), 'ok Dana: Yes to "Archive email". Your call that waited for it goes ahead.');
	v := pg_temp.tr_calls(v_binding, 'qorpera_await_action_review', jsonb_build_object('p_review_id', v_held.id, 'p_park', false, 'p_leaving', false));
	perform pg_temp.tl_is('14: which reads it', v ->> 'state', 'approved');
	v_held := pg_temp.qc_other(v_binding, 'o4', '{"action":"archive","mail":"q"}', false);
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('14: a no is said there as well, and its words come with the next round', pg_temp.qc_answers(v_held.id, 'deny', null, null, 'We keep them.') || ' ' || pg_temp.qc_word(v_last), 'ok Dana!: No to "Archive email". It does not go ahead. Do not ask for the same again.' || E'\n\n' || 'We keep them.');
	v_review := pg_temp.qc_other(v_binding, 'o1', v_call); v_no := pg_temp.qc_other(v_binding, 'o2', v_no_call);
	perform pg_temp.tl_is('15: nothing is approved before the yes', (pg_temp.tr_calls(v_binding, 'qorpera_thread_turn', '{}') -> 'approved')::text, '[]');
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('15: a yes to anything else wakes the thread, and nobody besides', pg_temp.qc_answers(v_review.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last),
		'ok Dana!: Yes to "Archive email". You may make exactly that call now, once, and nothing else. The yes lapses after 7 days.');
	perform pg_temp.tl_is('15: indeed nobody besides', pg_temp.qc_woken(), '0');
	perform pg_temp.tl_is('15: no other thread may do it', public.qorpera_thread_approved((select other from public.qorpera_threads as other where other.worker_id is null limit 1))::text, '[]');
	perform pg_temp.tl_is('15: a no does as well', pg_temp.qc_answers(v_no.id, 'deny'), 'ok');
	perform pg_temp.tr_pass();
	perform pg_temp.tl_is('16: a round begins', (pg_temp.tr_thread()).due, 'words');
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn', '{}') -> 'approved';
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,tool}' = 'manage_mail' and v #>> '{0,title}' = 'Archive email' and (v #>> '{0,arguments}')::jsonb = v_call and v #>> '{0,by}' = 'Dana' and (v #>> '{0,until}')::timestamptz - (v #>> '{0,at}')::timestamptz = interval '7 days', '16: which reads what it may do: ' || v::text);
	perform pg_temp.base_assert((select run.requested_by_user_id = v_payer and run.source_id is not null from public.qorpera_execution_runs as run where run.id = (v_binding ->> 'runId')::uuid), '16: on the plan of its own member');
	perform pg_temp.tl_is('17: it may make that call, once, and no other', concat_ws(' ', pg_temp.qc_begins(v_binding, 'manage_mail', '{"action":"archive","mail":"w"}'), pg_temp.qc_begins(v_binding, 'manage_mail', v_call), pg_temp.qc_begins(v_binding, 'manage_mail', v_call)), 'review approved review');
	perform pg_temp.tl_is('17: after that nothing is open', (pg_temp.tr_calls(v_binding, 'qorpera_thread_turn', '{}') -> 'approved')::text, '[]');
	perform pg_temp.base_assert((select count(*) from public.qorpera_company_mail_outbox) = v_mails, '17: and no letter came of it');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_files public.qorpera_action_reviews; v_last bigint; v_hook uuid;
begin
	v_review := pg_temp.qc_asks(v_binding, 's1', pg_temp.qc_call('new@example.com'));
	v_files := pg_temp.qc_asks(v_binding, 's2', pg_temp.qc_call('files@example.com') || '{"attachments":["Offers/bike.pdf"]}');
	perform pg_temp.tr_over(v_binding);
	select mailbox.hook_id into v_hook from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.local_part = 'hello' and mailbox.removed_at is null;
	v_last := pg_temp.tr_last();
	update public.qorpera_event_hooks set status = 'paused' where id = v_hook;
	perform pg_temp.tl_is('18: what cannot go out takes no yes, and says why', pg_temp.qc_answers(v_review.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last) || ' ' || pg_temp.tl_list(), '0A000 The mailbox is paused; a member resumes it none files@example.com "A time for your bike" waits, new@example.com "A time for your bike" waits');
	perform pg_temp.base_assert((select review.answer is null from public.qorpera_action_reviews as review where review.id = v_review.id), '18: so the card still waits');
	update public.qorpera_event_hooks set status = 'active' where id = v_hook;
	perform pg_temp.tl_is('18: and takes it afterwards', pg_temp.qc_answers(v_review.id, 'allow_once'), 'ok');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 1, last_error = 'Invalid `to` field' where 'new@example.com' = any (recipients_to);
	perform pg_temp.tl_is('20: its own that did not go out waits for nobody', pg_temp.qc_resend('new@example.com'), 'not_sent -');
	perform pg_temp.tl_is('5: words have their length', pg_temp.qc_answers(v_files.id, 'deny', null, null, repeat('a', 2001)), '22023 These words are too long');
	perform pg_temp.tl_is('5: and belong to a no', pg_temp.qc_answers(v_files.id, 'allow_once', null, null, 'Fine.'), '22023 Only Always allow saves a rule');
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('19: a letter with files is sent by the thread itself', pg_temp.qc_answers(v_files.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last),
		'ok Dana!: Yes to your letter to files@example.com, "A time for your bike". You may make exactly that call now, once, and nothing else. The yes lapses after 7 days.');
	perform pg_temp.tl_is('19: and not by the yes', pg_temp.qc_mails('files@example.com'), '0');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_paused public.qorpera_action_reviews; v_ended public.qorpera_action_reviews; v_last bigint; v jsonb; v_state text;
begin
	v_paused := pg_temp.qc_asks(v_binding, 'p1', pg_temp.qc_call('new@example.com'));
	v_ended := pg_temp.qc_asks(v_binding, 'p2', pg_temp.qc_call('late@example.com'));
	perform pg_temp.tl_answered('known@example.com');
	perform pg_temp.qc_pause(true);
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 'p3', 'p_request', pg_temp.qc_call('known@example.com')));
	perform pg_temp.base_assert(v ->> 'error' is not null and not exists (select 1 from public.qorpera_company_mail_outbox as mail where 'known@example.com' = any (mail.recipients_to) and mail.subject <> 'Long ago'), '21: while the company is paused no run sends: ' || v::text);
	perform pg_temp.tl_is('21: and no yes does', pg_temp.qc_answers(v_paused.id, 'allow_once'), '55000 Company execution is paused');
	perform pg_temp.qc_pause(false);
	set local session_replication_role = replica;
	update public.qorpera_runtime_workers set state = 'cancelled', result = '{}' where id = (pg_temp.tr_thread()).worker_id returning state into strict v_state;
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', jsonb_build_object('p_call_id', 'p4', 'p_request', pg_temp.qc_call('known@example.com')));
	perform pg_temp.tl_is('21: nor does a run whose work was called off', v ->> 'error', 'Worker was cancelled');
	update public.qorpera_runtime_workers set state = 'active', result = null where id = (pg_temp.tr_thread()).worker_id;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('21: afterwards it does', pg_temp.qc_answers(v_paused.id, 'allow_once'), 'ok');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	v_last := pg_temp.tr_last();
	perform pg_temp.tl_is('22: what an ended thread has asked can still be answered, and nobody is told', pg_temp.qc_answers(v_ended.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last), 'ok none');
	perform pg_temp.tl_is('22: but the letter goes', pg_temp.qc_mails('late@example.com'), '1');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_no public.qorpera_action_reviews; v_last bigint;
begin
	v_review := pg_temp.qc_asks(v_binding, 'c1', pg_temp.qc_call('new@example.com'));
	v_no := pg_temp.qc_asks(v_binding, 'c2', pg_temp.qc_call('two@example.com'));
	perform pg_temp.tr_over(v_binding);
	v_last := pg_temp.tr_last();
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where number = 1;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('23: a card that is no thread''s takes no words with a no', pg_temp.qc_answers(v_no.id, 'deny', null, null, 'We have called them.'), '22023 Only Always allow saves a rule');
	perform pg_temp.tl_is('23: and its yes', pg_temp.qc_answers(v_review.id, 'allow_once') || ' ' || pg_temp.qc_word(v_last), 'ok none');
	perform pg_temp.tl_is('23: wakes the agent of the conversation as ever, and sends nothing by itself', pg_temp.qc_mails('new@example.com') || ' ' || pg_temp.qc_woken(), '0 1');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_call constant jsonb := '{"action":"archive","mail":"x"}'; v_review public.qorpera_action_reviews; v_open public.qorpera_action_reviews; v_letter public.qorpera_action_reviews; v_files public.qorpera_action_reviews; v_last bigint; v_day text;
begin
	v_review := pg_temp.qc_other(v_binding, 'l1', v_call); v_open := pg_temp.qc_other(v_binding, 'l2', '{"action":"archive","mail":"y"}');
	v_letter := pg_temp.qc_asks(v_binding, 'l3', pg_temp.qc_call('new@example.com'));
	v_files := pg_temp.qc_asks(v_binding, 'l4', pg_temp.qc_call('files@example.com') || '{"attachments":["Offers/bike.pdf"]}');
	perform pg_temp.tl_is('24: a card says how long its yes counts, and a letter that goes at once does not', concat_ws(' | ', pg_temp.qc_card(v_review.id)::text, pg_temp.qc_card(v_files.id) ->> 'counts', coalesce(pg_temp.qc_card(v_letter.id) ->> 'counts', 'nothing')),
		'{"counts": "Once, within 7 days of the yes."} | Once, within 7 days of the yes. | nothing');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tl_is('24: two yes', pg_temp.qc_answers(v_review.id, 'allow_once') || ' ' || pg_temp.qc_answers(v_files.id, 'allow_once'), 'ok ok');
	v_last := pg_temp.tr_last();
	perform pg_temp.qc_given(v_review.id, interval '6 days 23 hours'); perform pg_temp.qc_given(v_files.id, interval '7 days 1 hour');
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set created_at = clock_timestamp() - interval '30 days' where id = v_open.id;
	set local session_replication_role = origin;
	v_day := (select to_char(review.answered_at at time zone 'UTC', 'FMDD Mon') from public.qorpera_action_reviews as review where review.id = v_files.id);
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.tl_is('25: one that is older than that lapses, and the thread is told and not woken', (select string_agg(entry.from_kind || case when entry.wakes then '!' else '' end || ': ' || entry.says, ' // ' order by entry.seq) from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.says like 'The yes%'),
		'platform: The yes to your letter to files@example.com, "A time for your bike" has lapsed: it was given on ' || v_day || '. Ask again if it is still needed.');
	perform pg_temp.base_assert(pg_temp.tl_list() not like '%files@example.com%', '25: nor does that letter stand among those allowed: ' || pg_temp.tl_list());
	perform pg_temp.tl_is('25: the younger one counts', (select jsonb_agg(given.value ->> 'tool')::text from jsonb_array_elements(public.qorpera_thread_approved(pg_temp.tr_thread())) as given(value)), '["manage_mail"]');
	perform pg_temp.base_assert((select review.answer is null and review.lapsed_at is null from public.qorpera_action_reviews as review where review.id = v_open.id), '25: what nobody has answered does not lapse');
	v_last := pg_temp.tr_last();
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.tl_is('25: it is told once', (select count(*)::text from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.says like 'The yes%'), '0');
	perform pg_temp.qc_given(v_review.id, interval '8 days');
	perform pg_temp.tl_is('25: one that was used is not touched', pg_temp.qc_answers(v_letter.id, 'allow_once'), 'ok'); perform pg_temp.qc_given(v_letter.id, interval '8 days');
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.base_assert((select review.lapsed_at is null from public.qorpera_action_reviews as review where review.id = v_letter.id) and (select review.lapsed_at is not null from public.qorpera_action_reviews as review where review.id = v_review.id), '25: only what was never used lapses');
	perform pg_temp.tr_pass();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tl_is('26: with a yes that has lapsed the call is asked about again', pg_temp.qc_begins(v_binding, 'manage_mail', v_call), 'review');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews;
begin
	v_review := pg_temp.qc_other(v_binding, 'z1', '{"action":"archive","mail":"x"}');
	perform pg_temp.tr_over(v_binding);
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where number = 1;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('27: a card that is no thread''s says nothing of it', coalesce(pg_temp.qc_card(v_review.id)::text, 'nothing') || ' ' || pg_temp.qc_answers(v_review.id, 'allow_once'), 'nothing ok');
	perform pg_temp.qc_given(v_review.id, interval '300 days');
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.base_assert((select review.lapsed_at is null from public.qorpera_action_reviews as review where review.id = v_review.id), '27: and its yes never lapses');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_call constant jsonb := pg_temp.qc_call('new@example.com'); v_review public.qorpera_action_reviews; v_twice public.qorpera_action_reviews; v jsonb; v_first uuid; v_last bigint;
begin
	v_review := pg_temp.qc_asks(v_binding, 'i1', v_call); v_twice := pg_temp.qc_asks(v_binding, 'i2', v_call || '{"cc":[]}');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tl_is('28: a yes', pg_temp.qc_answers(v_review.id, 'allow_once'), 'ok');
	select mail.id into strict v_first from public.qorpera_company_mail_outbox as mail where 'new@example.com' = any (mail.recipients_to);
	v_last := pg_temp.tr_last();
	perform pg_temp.base_assert(pg_temp.qc_answers(v_twice.id, 'allow_once') = 'ok' and pg_temp.qc_word(v_last) like 'Dana: Yes to your letter to new@example.com, "A time for your bike". You have sent this very letter already, on % UTC. It is on its way. No second one was sent.', '28: a second card for the same letter sends none: ' || pg_temp.qc_word(v_last));
	perform pg_temp.tr_pass(); update public.qorpera_threads set rests_until = null where number = 1; v_binding := pg_temp.tr_starts();
	v := pg_temp.qc_sends(v_binding, 'i3', v_call || '{"to":["New@example.com"],"text":" Hello.\n"}');
	perform pg_temp.base_assert(v ->> 'mailId' = v_first::text and v ->> 'runId' = v_binding ->> 'runId' and v ->> 'schema' = 'qorpera.agent-mail/v1' and v #>> '{already,state}' = 'on_its_way' and v #>> '{already,says}' like 'You have sent this very letter already, on % UTC. It is on its way. No second one was sent.',
		'28: written again in a later round it is the one that went: ' || v::text);
	perform pg_temp.qc_status('new@example.com', 'sent', 1);
	v := pg_temp.qc_sends(v_binding, 'i4', v_call);
	perform pg_temp.base_assert(v #>> '{already,state}' = 'sent' and v #>> '{already,says}' like '% It went out. No second one was sent.', '28: also when it is out: ' || v::text);
	perform pg_temp.qc_status('new@example.com', 'failed', 8);
	v := pg_temp.qc_sends(v_binding, 'i5', v_call);
	perform pg_temp.base_assert(v #>> '{already,state}' = 'maybe_sent' and v #>> '{already,says}' like '% Nobody knows whether it arrived. No second one was sent.', '28: and when nobody knows: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_thread_letter_already((v_binding ->> 'runId')::uuid, array['new@example.com'], v_call) is not null and public.qorpera_thread_letter_already(extensions.gen_random_uuid(), array['new@example.com'], v_call) is null, '28: it is the letter of this thread, and nobody else is answered with it');
	perform pg_temp.tl_is('28: so there is one', pg_temp.qc_mails('new@example.com'), '1');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set in_reply_to_delivery_id = v_twice.id, body = E'Yes,\n  that is fine.\n\nWritten and sent by Co-Founder, an AI agent working for Bikes.' where id = v_first;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('28: the same short answer to another letter of theirs is no copy, to the same one it is, and when it answers nothing as well', pg_temp.qc_same(v_binding, v_call || '{"text":"Yes, that is fine."}', array[v_review.id::text, upper(v_twice.id::text), null]), 'false true true');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set in_reply_to_delivery_id = null, body = E'Hello.\n\nWritten and sent by Co-Founder, an AI agent working for Bikes.' where id = v_first;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('28: and what it first wrote by itself it may say again as an answer', pg_temp.qc_same(v_binding, v_call || '{"subject":" A  time for your bike"}', array[v_review.id::text, null]), 'false true');
	perform pg_temp.qc_status('new@example.com', 'sent', 1);
	perform pg_temp.base_assert(not (pg_temp.qc_sends(v_binding, 'i6', v_call || '{"text":"Hello. We have found your lamp."}')) ? 'already' and not (pg_temp.qc_sends(v_binding, 'i7', v_call || '{"subject":"Your lamp"}')) ? 'already', '28: another letter goes');
	perform pg_temp.tl_is('28: which makes three', pg_temp.qc_mails('new@example.com'), '3');
	perform pg_temp.tl_answered('cy@example.com');
	perform pg_temp.base_assert(not (pg_temp.qc_sends(v_binding, 'i8', v_call || '{"cc":["cy@example.com"]}')) ? 'already', '28: and to somebody more as well');
	delete from public.qorpera_company_mail_outbox as mail where 'new@example.com' = any (mail.recipients_to) and mail.id <> v_first;
	perform pg_temp.qc_status('new@example.com', 'failed', 1);
	perform pg_temp.tl_is('28: one that surely reached nobody is written again as the first was', pg_temp.qc_sends(v_binding, 'i9', v_call) ->> 'error', 'The company has never written to that address; the first letter to it needs a member''s yes');
	perform pg_temp.tl_is('28: with a yes', pg_temp.qc_answers((pg_temp.qc_asks(v_binding, 'i9b', v_call)).id, 'allow_once'), 'ok');
	perform pg_temp.tl_is('28: it goes', pg_temp.qc_mails('new@example.com'), '2');
	delete from public.qorpera_company_mail_outbox as mail where 'new@example.com' = any (mail.recipients_to) and mail.id <> v_first;
	perform pg_temp.qc_status('new@example.com', 'sent', 1, '6 days 23 hours');
	perform pg_temp.base_assert(pg_temp.qc_sends(v_binding, 'j1', v_call) ? 'already', '28: within a week');
	perform pg_temp.qc_status('new@example.com', 'sent', 1, '7 days 1 hour');
	perform pg_temp.base_assert(not (pg_temp.qc_sends(v_binding, 'j2', v_call)) ? 'already', '28: and no longer');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_call constant jsonb := pg_temp.qc_call('new@example.com'); v_review public.qorpera_action_reviews; v jsonb;
begin
	v_review := pg_temp.qc_asks(v_binding, 'k1', v_call);
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, ''Your bike'', ''We come on Thursday.'')', v_review.id, extensions.gen_random_uuid()));
	v := pg_temp.qc_sends(v_binding, 'k2', v_call);
	perform pg_temp.base_assert(v #>> '{already,says}' like 'Dana has changed this letter and sent it already, on % UTC. It is on its way. No second one was sent.' and v ->> 'subject' = 'Your bike', '29: what a member has changed and sent does not go in the old words as well: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set action = jsonb_set(action, '{arguments}', to_jsonb((v_call || jsonb_build_object('inReplyTo', v_review.id))::text)) where id = v_review.id;
	set local session_replication_role = origin;
	perform pg_temp.tl_is('29: there it is the letter it first answered that counts', pg_temp.qc_same(v_binding, v_call, array[v_review.id::text, v_review.run_id::text, null]), 'true false true');
	perform pg_temp.tl_pressed(null, extensions.gen_random_uuid(), 'bo@example.com', 'A time for your bike');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set body = E'Hello.\n\nWritten and sent by Co-Founder, an AI agent working for Bikes.' where 'bo@example.com' = any (recipients_to);
	set local session_replication_role = origin;
	perform pg_temp.base_assert(not (pg_temp.qc_sends(v_binding, 'k3', pg_temp.qc_call('bo@example.com'))) ? 'already', '29: what somebody else here has written is not the thread''s');
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where number = 1;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_thread_letter_already((v_binding ->> 'runId')::uuid, array['bo@example.com'], pg_temp.qc_call('bo@example.com')) is null, '29: and who is no thread sends as ever');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_hers integer; v_other integer; v_nobody integer; v_offer integer; v_letter public.qorpera_action_reviews; v_elsewhere public.qorpera_action_reviews; v_moved public.qorpera_action_reviews; v_last bigint; v_event jsonb; v_why constant text := 'Not sent. Dana had taken agreement 1 and can''t any more, so it is an offer again.';
begin
	v_hers := pg_temp.qc_agrees(v_binding, 'a', '{"name":"Ann","reach":"Ann@example.com"}'); v_other := pg_temp.qc_agrees(v_binding, 'b', '{"name":"Bo","reach":"bo@example.com"}'); v_nobody := pg_temp.qc_agrees(v_binding, 'c', '{"name":"Cy"}'); v_offer := pg_temp.qc_agrees(v_binding, 'd', '{"name":"Ann","reach":"ann@example.com"}');
	perform pg_temp.tl_is('30: three are taken', concat_ws(' ', pg_temp.qc_takes(v_hers, 'seen'), pg_temp.qc_takes(v_other, 'seen'), pg_temp.qc_takes(v_nobody, 'seen')), 'ok ok ok');
	v_letter := pg_temp.qc_asks(v_binding, 'p1', pg_temp.qc_call('ann@example.com')); v_elsewhere := pg_temp.qc_asks(v_binding, 'p2', pg_temp.qc_call('di@example.com'));
	perform pg_temp.tl_is('30: a letter keeps what it could promise to whom it goes, and what is with nobody knows whom', pg_temp.qc_promised(v_letter.id) || ' | ' || pg_temp.qc_promised(v_elsewhere.id), v_hers || ',' || v_nobody || ' | ' || v_nobody);
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.tl_is('30: one with a quite different customer falls', pg_temp.qc_takes(v_other, 'cannot'), 'ok');
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.base_assert((select count(*) = 2 from public.qorpera_thread_questions((pg_temp.tr_thread()).id)), '30: and stops no letter');
	perform pg_temp.tl_is('31: the one it is about falls', pg_temp.qc_takes(v_hers, 'cannot'), 'ok');
	perform pg_temp.tl_is('31: a yes is refused at once, and says why', pg_temp.qc_answers(v_letter.id, 'allow_once'), '55000 ' || v_why);
	perform pg_temp.tl_is('31: and nothing goes', pg_temp.qc_mails('ann@example.com'), '0');
	v_last := pg_temp.tr_last();
	perform pg_temp.qc_mail_on(false);
	perform public.qorpera_thread_questions_pass(clock_timestamp());
	perform pg_temp.tl_is('31: while nobody is told by mail no yes sends a letter, whatever it says', pg_temp.qc_answers(v_elsewhere.id, 'allow_once'), '55000 Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.');
	perform pg_temp.base_assert((select count(*) = 2 from public.qorpera_thread_questions((pg_temp.tr_thread()).id)), '31: and no card is closed for it');
	perform pg_temp.qc_mail_on(true);
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.tl_is('32: the next minute closes the card', (select review.answer || ' ' || coalesce(review.answered_by_user_id::text, 'nobody') || ' ' || review.closed_why from public.qorpera_action_reviews as review where review.id = v_letter.id), 'deny nobody ' || v_why);
	select event.body #> '{entry,data}' into strict v_event from public.qorpera_session_events as event where event.session_id = v_letter.card_session_id and event.event_type = 'authorization_decision' and event.body #>> '{entry,data,interactionId}' = v_letter.id::text;
	perform pg_temp.base_assert(v_event ->> 'decision' = 'declined' and v_event -> 'answeredBy' = 'null' and v_event #>> '{answer,note}' = v_why, '32: which says so itself, in nobody''s name: ' || v_event::text);
	perform pg_temp.tl_is('32: the thread hears it and is woken', (select string_agg(entry.from_kind || case when entry.wakes then '!' else '' end || ': ' || entry.says, ' // ' order by entry.seq) from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.says like 'About your letter%'),
		'platform!: About your letter to ann@example.com, "A time for your bike", which waited for a yes: ' || v_why || ' You may write a new one that fits how it stands now.');
	perform pg_temp.tl_is('32: and need not stand still for it', (pg_temp.tr_thread()).waited || ' ' || coalesce((pg_temp.tr_thread()).rests_until::text, 'no rest'), '0 no rest');
	perform pg_temp.tl_is('32: the letter waits no more', pg_temp.tl_list(), 'di@example.com "A time for your bike" waits');
	perform pg_temp.tl_is('32: and a yes that comes late hears why', pg_temp.qc_answers(v_letter.id, 'allow_once'), '55000 ' || v_why);
	perform pg_temp.tl_is('32: no agent is set to work by it', pg_temp.qc_woken(), '0');
	perform pg_temp.tl_is('33: the other letter goes', pg_temp.qc_answers(v_elsewhere.id, 'allow_once'), 'ok');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review public.qorpera_action_reviews; v_number integer; v_text text;
begin
	v_number := pg_temp.qc_agrees(v_binding, 'a', '{"name":"Ann","reach":"ann@example.com"}');
	perform pg_temp.tl_is('34: taken', pg_temp.qc_takes(v_number, 'seen'), 'ok');
	v_review := pg_temp.qc_asks(v_binding, 'q1', pg_temp.qc_call('ann@example.com'));
	perform pg_temp.base_assert(public.qorpera_letter_promise_fell(v_review) is null, '34: as long as it holds nothing has fallen');
	update public.qorpera_agreements set version = version + 1, taken_version = version + 1 where number = v_number;
	perform pg_temp.tl_is('34: changed, though taken again', public.qorpera_letter_promise_fell(v_review), 'Not sent. Agreement 1 has been changed since this letter was written.');
	update public.qorpera_agreements set version = version - 1, taken_version = version - 1, day = current_date - 1 where number = v_number;
	perform pg_temp.tl_is('34: over', public.qorpera_letter_promise_fell(v_review), 'Not sent. Agreement 1 is over.');
	perform pg_temp.tl_is('34: and what is over is no promise of a new letter', pg_temp.qc_promised((pg_temp.qc_asks(v_binding, 'q2', pg_temp.qc_call('ann@example.com', 'Thank you'))).id), 'none');
	update public.qorpera_agreements set day = current_date + 5, cancelled_at = clock_timestamp(), cancelled_why = 'Kim called.' where number = v_number;
	perform pg_temp.tl_is('34: called off', public.qorpera_letter_promise_fell(v_review), 'Not sent. Agreement 1 was called off.');
	update public.qorpera_agreements set cancelled_at = null, cancelled_why = null where number = v_number;
	update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.tl_is('34: and when who had taken it may only read', public.qorpera_letter_promise_fell(v_review), 'Not sent. Dana had taken agreement 1 and can''t any more, so it is an offer again.');
end $$;
rollback to savepoint qc_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_letter_promises', 'select, insert, update, delete'), '13: ' || v_role || ' reaches the promises');
		foreach v_call in array array['qorpera_thread_questions(uuid)', 'qorpera_thread_question_says(public.qorpera_action_reviews)', 'qorpera_thread_letter_goes(public.qorpera_action_reviews)', 'qorpera_thread_approved(public.qorpera_threads)', 'qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)', 'qorpera_thread_question_answered(public.qorpera_action_reviews,boolean,text)', 'qorpera_thread_questions_pass(timestamptz)', 'qorpera_letter_promises_noted(public.qorpera_action_reviews)', 'qorpera_letter_promise_fell(public.qorpera_action_reviews)', 'qorpera_thread_letter_already(uuid,text[],jsonb)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '13: ' || v_role || ' may call ' || v_call); end loop;
	end loop;
end $$;
rollback;
