-- @fixture 1549_a_threads_question_gets_its_card.test.sql until "savepoint qc_ready;"
create function pg_temp.fl_wrote(p_from text, p_form boolean default false) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43), 'profile_id', pg_temp.clp_company(),
		'environment_id', mailbox.environment_id, 'mailbox_id', mailbox.id, 'received_at', clock_timestamp(), 'from_address', p_from, 'subject', 'A question', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb,
		'authentication', '{"spf":"pass","dkim":"pass","dmarc":"pass"}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', p_form))).* from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() limit 1;
	set local session_replication_role = origin;
end $$;
create function pg_temp.fl_asks(p_binding jsonb, p_id text, p_call jsonb) returns text language sql as $$
	select review.decision || ' ' || coalesce(review.action #>> '{details,uncheckedAddress}', 'none') || ': ' || review.reason from pg_temp.qc_asks(p_binding, p_id, p_call) as review
$$;
create function pg_temp.fl_state(p_to text, p_status text) returns text language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = p_status where p_to = any (recipients_to);
	set local session_replication_role = origin;
	return '';
end $$;
create function pg_temp.fl_why(p_call text) returns text language sql as $$
	select (why.v ->> 'kind') || ' ' || coalesce(why.v ->> 'who', 'nobody') from public.qorpera_action_reviews as review cross join lateral (select public.qorpera_letter_asks(review) as v) as why where review.call_id = p_call
$$;
create function pg_temp.fl_other(p_id text, p_call jsonb) returns text language plpgsql as $$
declare v_binding constant jsonb := current_setting('qorpera_test.fl_other')::jsonb; v_review public.qorpera_action_reviews;
begin
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_record_action_review(v_binding, jsonb_build_object('callId', p_id, 'tool', 'send_mail', 'effect', 'external', 'argumentSha256', pg_temp.qc_sha(p_call), 'action', jsonb_build_object('title', 'Send an email', 'arguments', p_call::text),
		'decision', 'allow', 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'It is asked for.', 'proposedRule', null, 'reviewerModel', 'm'));
	select review.* into strict v_review from public.qorpera_action_reviews as review where review.run_id = (v_binding ->> 'runId')::uuid and review.call_id = p_id;
	return v_review.decision || ' ' || coalesce(v_review.action #>> '{details,uncheckedAddress}', 'none');
end $$;
select set_config('qorpera_test.fl_other', pg_temp.cwf_post(pg_temp.cwf_alice(), 'Answer them')::text, false);

do $$
declare v_binding jsonb := pg_temp.tl_begins(); v_review uuid; v_dana constant text := (select account.email from auth.users as account where account.id = pg_temp.cis_dana());
begin
	perform pg_temp.fl_wrote('ann@example.com');
	perform pg_temp.tl_is('1: a first letter to somebody who has written waits for a yes', pg_temp.fl_asks(v_binding, 'a1', pg_temp.qc_call('ann@example.com')), 'ask ann@example.com: The company has never written to this address before, so a member decides. It is asked for.');
	perform pg_temp.tl_is('1: and is not sent without one', pg_temp.qc_sends(v_binding, 'a2', pg_temp.qc_call('ann@example.com')) ->> 'error', 'The company has never written to that address; the first letter to it needs a member''s yes');
	perform pg_temp.tl_is('1: so none has gone', pg_temp.qc_mails('ann@example.com'), '0');
	perform pg_temp.tl_is('2: nor one to somebody who never wrote', pg_temp.fl_asks(v_binding, 'b1', pg_temp.qc_call('new@example.com')), 'ask new@example.com: Nobody at this address has written to the company, and it has never written to them, so a member decides. It is asked for.');
	perform pg_temp.fl_wrote('typed@example.com', true);
	perform pg_temp.tl_is('2: nor to an address from a form', pg_temp.fl_asks(v_binding, 'b2', pg_temp.qc_call('typed@example.com')), 'ask typed@example.com: Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. It is asked for.');
	perform pg_temp.tl_is('2: a member of the company is nobody new', pg_temp.fl_asks(v_binding, 'b3', pg_temp.qc_call(v_dana)), 'allow none: It is asked for.');

	select review.id into strict v_review from public.qorpera_action_reviews as review where review.call_id = 'a1';
	perform pg_temp.tl_is('3: a member says yes', pg_temp.qc_answers(v_review, 'allow_once'), 'ok');
	perform pg_temp.tl_is('3: and the letter goes', pg_temp.qc_mails('ann@example.com'), '1');
	perform pg_temp.tl_is('3: the next one to them waits for nobody', pg_temp.fl_asks(v_binding, 'c1', pg_temp.qc_call('ANN@example.com', 'The next')), 'allow none: It is asked for.');
	perform pg_temp.tl_is('3: a copy to somebody new does, and says to whom', pg_temp.fl_asks(v_binding, 'c2', pg_temp.qc_call('ann@example.com', 'A copy') || '{"cc":["bo@example.com"]}'), 'ask bo@example.com: Nobody at this address has written to the company, and it has never written to them, so a member decides. It is asked for.');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = 'cancelled' where 'ann@example.com' = any (recipients_to);
	set local session_replication_role = origin;
	perform pg_temp.tl_is('3: a letter that was taken back after its yes makes nobody known', split_part(pg_temp.fl_asks(v_binding, 'c3', pg_temp.qc_call('ann@example.com', 'Once more')), ':', 1), 'ask ann@example.com');
	perform pg_temp.tl_is('3: nor does one that never got through', pg_temp.fl_state('ann@example.com', 'failed') || split_part(pg_temp.fl_asks(v_binding, 'c4', pg_temp.qc_call('ann@example.com', 'And again')), ':', 1), 'ask ann@example.com');
	perform pg_temp.tl_is('3: one on its way does', pg_temp.fl_state('ann@example.com', 'delivering') || split_part(pg_temp.fl_asks(v_binding, 'c5', pg_temp.qc_call('ann@example.com', 'And then')), ':', 1), 'allow none');
	perform pg_temp.tl_is('3: and one that went', pg_temp.fl_state('ann@example.com', 'sent') || split_part(pg_temp.fl_asks(v_binding, 'c6', pg_temp.qc_call('ann@example.com', 'At last')), ':', 1), 'allow none');
	perform pg_temp.tl_is('3: the card says which it is, and about whom', pg_temp.fl_why('a1') || ', ' || pg_temp.fl_why('b1') || ', ' || pg_temp.fl_why('b2') || ', ' || pg_temp.fl_why('c2'),
		'first_answer ann@example.com, first_letter new@example.com, first_letter typed@example.com, first_letter bo@example.com');

	perform pg_temp.fl_wrote('eve@example.com');
	perform pg_temp.tl_is('4: another agent of the company answers who has written as before', pg_temp.fl_other('d1', pg_temp.qc_call('eve@example.com')), 'allow none');
	perform pg_temp.tl_is('4: and asks about the others as before', pg_temp.fl_other('d2', pg_temp.qc_call('new@example.com')) || ', ' || pg_temp.fl_other('d3', pg_temp.qc_call('typed@example.com')), 'ask new@example.com, ask typed@example.com');
	perform pg_temp.tl_is('4: and its cards say what they said', pg_temp.fl_why('d2') || ', ' || pg_temp.fl_why('d3'), 'first_letter nobody, doubt nobody');

	perform pg_temp.fl_state('ann@example.com', 'cancelled');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null where number = 1;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tl_is('5: in a later round a yes whose letter was taken back opens nothing either', split_part(pg_temp.fl_asks(v_binding, 'e1', pg_temp.qc_call('ann@example.com', 'In a new round')), ':', 1), 'ask ann@example.com');
end $$;
