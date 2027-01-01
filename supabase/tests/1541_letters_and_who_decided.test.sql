-- @fixture 1520_take_back_a_live_change.test.sql until "savepoint tb_ready;"
create function pg_temp.lw_as(p_user uuid) returns void language sql as $$ select set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true) $$;
create function pg_temp.lw_letters(p_more text default 'p_hours => 24') returns jsonb language plpgsql as $$
declare v jsonb;
begin
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_letters(%L, %s)', pg_temp.clp_company(), p_more));
	perform pg_temp.lw_as(pg_temp.cis_dana());
	return v;
end $$;
create function pg_temp.lw_open() returns uuid language sql as $$
	select session.id from public.qorpera_shared_sessions as session where session.profile_id = pg_temp.clp_company() and session.status = 'open' and public.qorpera_can_write_session(session.id) order by session.created_at, session.id limit 1
$$;
create function pg_temp.lw_run() returns uuid language sql as $$ select ran.run_id from public.qorpera_thread_runs(pg_temp.tr_thread()) as ran(run_id) limit 1 $$;
create function pg_temp.lw_asks(p_call text, p_to text, p_more jsonb default '{}', p_words jsonb default '{}') returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_action_reviews select (jsonb_populate_record(null::public.qorpera_action_reviews, jsonb_build_object('id', v_id, 'profile_id', pg_temp.clp_company(), 'run_id', pg_temp.lw_run(), 'call_id', p_call,
		'staff_agent_id', (select run.staff_agent_id from public.qorpera_execution_runs as run where run.id = pg_temp.lw_run()), 'tool_name', 'send_mail', 'effect', 'external', 'argument_sha256', repeat('c', 64), 'decision', 'ask', 'rule_ids', '{}', 'built_in', 'none',
		'reason', 'Nobody has written to them.', 'reviewer_model', 'm', 'approver_scope', 'owners_admins', 'card_session_id', pg_temp.lw_open(), 'created_at', clock_timestamp(),
		'action', jsonb_build_object('title', 'Send an email', 'arguments', (jsonb_build_object('from', pg_temp.lw_box(), 'to', array[p_to], 'subject', 'Your flat tyre', 'text', 'We come on Wednesday.') || p_words)::text)) || p_more)).*;
	set local session_replication_role = origin;
	return v_id;
end $$;
create function pg_temp.lw_box() returns text language sql as $$ select mailbox.local_part from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.removed_at is null order by mailbox.created_at limit 1 $$;
create function pg_temp.lw_mailbox() returns public.qorpera_company_mailboxes language plpgsql as $$
declare v_hook uuid := extensions.gen_random_uuid(); v_box public.qorpera_company_mailboxes%rowtype; v_environment uuid;
begin
	select environment_id into v_environment from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company();
	update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
	set local session_replication_role = replica;
	insert into public.qorpera_event_hooks select (jsonb_populate_record(null::public.qorpera_event_hooks, jsonb_build_object('id', v_hook, 'profile_id', pg_temp.clp_company(), 'environment_id', v_environment,
		'name', 'hello', 'purpose', 'mail', 'proof', 'mail', 'address', repeat('h', 43), 'status', 'active', 'max_body_bytes', 262144, 'per_minute', 60, 'created_by_user_id', pg_temp.cis_dana(), 'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	insert into public.qorpera_company_mailboxes(hook_id, profile_id, environment_id, local_part, created_by_user_id) values (v_hook, pg_temp.clp_company(), v_environment, 'hello', pg_temp.cis_dana()) returning * into v_box;
	set local session_replication_role = origin;
	return v_box;
end $$;
savepoint lw_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v jsonb; v_piece jsonb; v_rule uuid := extensions.gen_random_uuid(); v_bare uuid; v_gone timestamptz;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop())); v_piece := v #> '{pieces,0}';
	perform pg_temp.base_assert(jsonb_array_length(v -> 'pieces') = 1 and v_piece #>> '{decided,how}' = 'yes' and v_piece #>> '{decided,byUserId}' = pg_temp.cis_dana()::text and v_piece #>> '{decided,at}' is not null and v_piece -> 'gone' = 'null' and v ->> 'publishedAt' is not null,
		'1: what is live says who said yes and when: ' || v::text);
	v_bare := pg_temp.tb_beside(v_change, 'Nobody was asked', 'a', 'b', clock_timestamp() + interval '1 second');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set approved_by_user_id = null where id = v_bare;
	set local session_replication_role = origin;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop()));
	perform pg_temp.base_assert(v #>> '{pieces,0,decided,how}' = 'nobody' and v #>> '{pieces,0,title}' = 'Nobody was asked' and v #> '{pieces,1,liveAt}' = v_piece -> 'liveAt', '1: and where nobody did: ' || v::text);
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'b', 'c');
	perform pg_temp.tr_published('c');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop()));
	perform pg_temp.base_assert(v #>> '{pieces,1,gone,byUserId}' = pg_temp.cis_dana()::text and v #> '{pieces,1,liveAt}' = v_piece -> 'liveAt' and v #> '{pieces,0,gone}' = 'null' and (v ->> 'publishedAt')::timestamptz >= (v #>> '{pieces,1,gone,at}')::timestamptz - interval '1 second',
		'2: taken back, it keeps the time it went live, and the page its own: ' || v::text);
	v := (select item.value from jsonb_array_elements(public.qorpera_company_made(pg_temp.clp_company(), clock_timestamp())) as item(value) where item.value ->> 'id' = pg_temp.tb_shop()::text);
	perform pg_temp.base_assert((v ->> 'at')::timestamptz = (select change.published_at from public.qorpera_surface_changes as change where change.id = v_bare) or v ->> 'state' <> 'live', '2: a thing has been live since its newest piece that still is: ' || v::text);
	perform pg_temp.base_assert(v -> 'decided' = (select public.qorpera_change_decided(change) from public.qorpera_surface_changes as change where change.id = v_bare) and v #>> '{decided,how}' is not null, '2: and its card says who decided that one: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set published_at = null where id = v_bare;
	perform pg_temp.base_assert(not pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop())) -> 'pieces' @> jsonb_build_array(jsonb_build_object('changeId', v_bare)), '2: what has an address is live once it is published');
	update public.qorpera_surfaces set archetype = 'ops' where id = pg_temp.tb_shop();
	set local session_replication_role = origin;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop()));
	perform pg_temp.base_assert((select (piece.value ->> 'liveAt')::timestamptz = (select date_trunc('milliseconds', change.resolved_at) from public.qorpera_surface_changes as change where change.id = v_bare) from jsonb_array_elements(v -> 'pieces') as piece(value) where piece.value ->> 'changeId' = v_bare::text),
		'2: what has none is in use from the yes on, and has its history too: ' || v::text);
end $$;
rollback to savepoint lw_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype; v jsonb;
begin
	perform pg_temp.tr_two_wait();
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = (pg_temp.tr_hand_in('shop')).change_id;
	perform pg_temp.tr_dana(format('select public.qorpera_answer_shown_work(%L, %L, false, %L)', v_change.session_id, jsonb_build_object(v_change.id, v_change.head_sha), 'Too loud'));
	perform pg_temp.tr_committed();
	select item.value into v from jsonb_array_elements(pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'handIns') as item(value) where item.value ->> 'changeId' = v_change.id::text;
	perform pg_temp.base_assert(v #>> '{answered,yes}' = 'false' and v #>> '{answered,byUserId}' = pg_temp.cis_dana()::text, '3: a no has a name too: ' || v::text);
end $$;
rollback to savepoint lw_ready;

do $$
declare v_mail uuid := extensions.gen_random_uuid(); v jsonb; v_waits uuid; v_box public.qorpera_company_mailboxes%rowtype; v_day jsonb; v_rule uuid := extensions.gen_random_uuid(); v_sent jsonb; v_send uuid := extensions.gen_random_uuid(); v_talk text;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	v_box := pg_temp.lw_mailbox();
	perform pg_temp.tr_starts();
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.base_assert(v_box.id is not null and pg_temp.lw_run() is not null and pg_temp.lw_open() is not null, 'there is a mailbox, a round and a conversation');
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, attempt_count, thread, settled_at)
	values (v_mail, v_box.profile_id, v_box.environment_id, v_box.id, pg_temp.lw_run(), 's1', extensions.gen_random_uuid(), 'Answers', array['kim@example.com'], 'Your flat tyre', 'We come on Wednesday.', 'sent', 1, repeat('k', 43), clock_timestamp());
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lw_letters() #>> '{letters,0,why,kind}' = 'unknown', '4: what nobody knows is not made up: ' || (pg_temp.lw_letters() #>> '{letters,0,why}'));
	perform pg_temp.lw_asks('s1', 'kim@example.com', '{"decision":"allow","approver_scope":null,"card_session_id":null}');
	perform pg_temp.base_assert(pg_temp.lw_letters() #>> '{letters,0,why,kind}' = 'checked', '4: one that was let through says so: ' || (pg_temp.lw_letters() #>> '{letters,0,why}'));
	set local session_replication_role = replica;
	insert into public.qorpera_review_rules(id, profile_id, scope, when_text, outcome, created_via) values (v_rule, pg_temp.clp_company(), 'company', 'answers to customers', 'allow_automatically', 'settings');
	update public.qorpera_action_reviews set rule_ids = array[v_rule] where call_id = 's1' and run_id = pg_temp.lw_run();
	perform pg_temp.base_assert(pg_temp.lw_letters() #>> '{letters,0,why,kind}' = 'rule' and pg_temp.lw_letters() #>> '{letters,0,why,says}' = 'answers to customers', '4: and by which rule');
	update public.qorpera_company_mail_outbox set call_id = 's2' where id = v_mail;
	update public.qorpera_action_reviews set run_id = extensions.gen_random_uuid(), rule_ids = '{}', decision = 'ask', approver_scope = 'owners_admins', answer = 'allow_once', answered_by_user_id = pg_temp.cis_dana(), answered_at = now(),
		consumed_at = (select mail.created_at - interval '1 second' from public.qorpera_company_mail_outbox as mail where mail.id = v_mail), consumed_run_id = pg_temp.lw_run() where call_id = 's1' and profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	v := pg_temp.lw_letters() #> '{letters,0,why}';
	perform pg_temp.base_assert(v ->> 'kind' = 'yes' and v ->> 'by' is not null and v ->> 'at' is not null, '5: a letter that waited says who said yes, though a later call sent it: ' || v::text);

	v_waits := pg_temp.lw_asks('w0', 'other@example.com', '{}', '{"bcc":["hidden@example.com"]}');
	v := (select letter.value from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'letterId' = v_waits::text);
	perform pg_temp.base_assert(v -> 'mayCorrect' = 'false' and v -> 'bcc' = '["hidden@example.com"]' and v ->> 'answerIn' is not null, '6: a hidden copy would be lost in a letter of her own, so this one is answered as it is: ' || v::text);
	begin
		perform pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, extensions.gen_random_uuid(), 'Your bike', 'Dear you'));
		raise exception 'corrected' using errcode = 'XX000';
	exception when sqlstate '0A000' then null; end;
	perform pg_temp.base_assert((select review.answer is null from public.qorpera_action_reviews as review where review.id = v_waits), '6: and the refusal has answered nothing');
	set local session_replication_role = replica;
	delete from public.qorpera_action_reviews where id = v_waits;
	set local session_replication_role = origin;
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_waits := pg_temp.lw_asks('w1', 'new@example.com');
	v := pg_temp.lw_letters(); v_day := public.qorpera_read_company_sessions(pg_temp.clp_company());
	perform pg_temp.base_assert(v #>> '{letters,0,letterId}' = v_waits::text and v #>> '{letters,0,why,kind}' = 'first_letter' and (v #>> '{letters,0,mayCorrect}')::boolean and v #>> '{letters,0,answerIn}' is not null, '6: what waits comes first and says why it asks: ' || (v #>> '{letters,0}'));
	perform pg_temp.base_assert((select count(*) = 1 from jsonb_array_elements(v_day -> 'needs') as need(value) where need.value ->> 'kind' = 'letter' and need.value ->> 'sessionId' = v_waits::text) and v_day #>> '{day,mailsWait}' = '1', '6: and stands among what needs her: ' || (v_day ->> 'needs'));
	v_sent := pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, v_send, 'Your bike', E'Dear you,\nWe come on Thursday.'));
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, v_send, 'Your bike', 'Again')) = v_sent, '7: pressed again it is the same letter');
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.base_assert((select count(*) = 1 and bool_and(mail.member_user_id = pg_temp.cis_dana() and mail.body = E'Dear you,\nWe come on Thursday.' and mail.recipients_to = array['new@example.com']) from public.qorpera_company_mail_outbox as mail where mail.id = (v_sent ->> 'mailId')::uuid),
		'7: it went out as her own, with her words and nothing added');
	perform pg_temp.base_assert((select review.answer = 'deny' from public.qorpera_action_reviews as review where review.id = v_waits) and (select count(*) = 1 from public.qorpera_company_mail_outbox as mail where mail.recipients_to = array['new@example.com']), '7: and the agent''s own stays here');
	select string_agg(entry.says, '|') into v_talk from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.from_kind = 'member' and entry.wakes;
	perform pg_temp.base_assert(v_talk like '%Do not send yours%We come on Thursday.%', '7: the agent is told what went out instead: ' || coalesce(v_talk, 'nothing'));
	v := pg_temp.lw_letters(format('p_thread_id => %L', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'letters') as letter(value) where letter.value ->> 'letterId' = v_sent ->> 'mailId' and letter.value #>> '{why,kind}' = 'corrected' and letter.value #>> '{why,by}' is not null and letter.value ->> 'threadId' = (pg_temp.tr_thread()).id::text),
		'7: and it stands among the letters of that agent, as corrected by her: ' || v::text);
end $$;
rollback to savepoint lw_ready;

do $$
declare v jsonb;
begin
	update public.qorpera_profile_members set role = 'contributor' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	begin
		perform pg_temp.tr_dana(format('select public.qorpera_set_letters_ask_first(%L, true)', pg_temp.clp_company()));
		raise exception 'taken';
	exception when insufficient_privilege then null; end;
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.base_assert(not public.qorpera_letters_ask_first(pg_temp.clp_company()), '8: nobody is asked about every letter until somebody wants that');
	v := pg_temp.tr_dana(format('select public.qorpera_set_letters_ask_first(%L, true)', pg_temp.clp_company()));
	perform pg_temp.base_assert((v ->> 'on')::boolean and v ->> 'by' is not null and public.qorpera_letters_ask_first(pg_temp.clp_company()) and pg_temp.lw_letters() #>> '{askFirst,on}' = 'true', '8: it is said who switched it on: ' || v::text);
	perform pg_temp.base_assert((select count(*) = 2 from regexp_matches((select f.prosrc from pg_proc as f where f.oid = 'public.qorpera_record_action_review(jsonb,jsonb)'::regprocedure), 'qorpera_letters_ask_first', 'g')), '8: and the review of every letter asks for it');
end $$;
rollback to savepoint lw_ready;
do $$
declare v_binding jsonb; v jsonb; v_word jsonb; v_next uuid := extensions.gen_random_uuid();
	c_review constant jsonb := '{"tool":"send_mail","effect":"external","argumentSha256":"%s","action":{"title":"Send an email","arguments":"{}"},"decision":"allow","ruleIds":[],"builtIn":"none","reason":"An answer to a customer.","proposedRule":null,"reviewerModel":"m"}';
begin
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_agrees', '{"p_agreement":{"key":"a","what":"Look at the kitchen.","where":"Main Street 4","day":"2099-01-05","time":"10:00","with":{"name":"Kim"},"said":[{"by":"Kim","says":"Fine."}]}}');
	perform pg_temp.base_assert((select (need.value ->> 'sessionId')::uuid = (select agreement.id from public.qorpera_agreements as agreement where agreement.profile_id = pg_temp.clp_company())
		from jsonb_array_elements(pg_temp.tr_dana(format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) -> 'needs') as need(value) where need.value ->> 'kind' = 'agreement'), '9: what waits leads to its own agreement: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', c_review || jsonb_build_object('callId', 'r1', 'argumentSha256', repeat('1', 64))));
	perform pg_temp.base_assert((select review.decision = 'allow' from public.qorpera_action_reviews as review where review.call_id = 'r1'), '9: an answer goes by itself: ' || v::text);
	perform pg_temp.tr_dana(format('select public.qorpera_set_letters_ask_first(%L, true)', pg_temp.clp_company()));
	v := pg_temp.tr_calls(v_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', c_review || jsonb_build_object('callId', 'r2', 'argumentSha256', repeat('2', 64))));
	perform pg_temp.base_assert((select review.decision = 'ask' and review.approver_scope = 'owners_admins' and public.qorpera_letter_asks(review) ->> 'kind' = 'every_letter' from public.qorpera_action_reviews as review where review.call_id = 'r2'),
		'9: and is asked about once they want that: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_record_action_review', jsonb_build_object('p_review', c_review || jsonb_build_object('callId', 'r3', 'tool', 'call_service', 'argumentSha256', repeat('3', 64))));
	perform pg_temp.base_assert((select review.decision = 'allow' from public.qorpera_action_reviews as review where review.call_id = 'r3'), '9: but nothing else is: ' || v::text);

	v_word := pg_temp.tr_dana(format('select public.qorpera_say_to_threads(%L, %L, %L)', pg_temp.clp_company(), extensions.gen_random_uuid(), 'We close on Mondays'));
	perform pg_temp.base_assert(jsonb_array_length(v_word -> 'threads') = (v_word ->> 'of')::integer and v_word #>> '{threads,0,name}' is not null and (select count(*) from jsonb_array_elements(v_word -> 'threads') as thread(value) where (thread.value ->> 'heard')::boolean) = (v_word ->> 'heard')::integer,
		'10: it names who has heard it and who has not: ' || v_word::text);
	v := pg_temp.tr_dana(format('select public.qorpera_correct_standing_word(%L, %L, %L)', v_word ->> 'wordId', v_next, 'We close on Tuesdays'));
	perform pg_temp.base_assert(v ->> 'says' = 'We close on Tuesdays' and pg_temp.tr_dana(format('select public.qorpera_correct_standing_word(%L, %L, %L)', v_word ->> 'wordId', v_next, 'We close on Tuesdays')) ->> 'wordId' = v ->> 'wordId', '10: corrected in one step, and once');
	v := pg_temp.tr_dana(format('select public.qorpera_read_standing_words(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(jsonb_array_length(v -> 'words') = 1 and v #>> '{words,0,says}' = 'We close on Tuesdays' and v #>> '{takenBack,0,says}' = 'We close on Mondays', '10: only the new one stands: ' || v::text);
	begin
		perform pg_temp.tr_dana(format('select public.qorpera_correct_standing_word(%L, %L, %L)', v_word ->> 'wordId', extensions.gen_random_uuid(), 'We close on Sundays'));
		raise exception 'corrected twice' using errcode = 'XX000';
	exception when sqlstate '55000' then null; end;
end $$;
rollback to savepoint lw_ready;
rollback;
