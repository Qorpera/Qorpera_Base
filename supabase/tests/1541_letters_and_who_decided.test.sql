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
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set published_at = (select change.published_at - interval '1 hour' from public.qorpera_surface_changes as change where change.id = v_change.id) where id = v_bare;
	set local session_replication_role = origin;
	create or replace function public.qorpera_site_seen_outside(p_site_id uuid) returns boolean language sql stable security definer set search_path = '' as 'select true';
	v := (select item.value from jsonb_array_elements(public.qorpera_company_made(pg_temp.clp_company(), clock_timestamp())) as item(value) where item.value ->> 'id' = pg_temp.tb_shop()::text);
	perform pg_temp.base_assert((v ->> 'at')::timestamptz = (select change.published_at from public.qorpera_surface_changes as change where change.id = v_bare) and v ->> 'state' = 'live', '2: a thing has been live since its newest piece that still is, and not since one that is gone: ' || v::text);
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
declare v_shop public.qorpera_surface_changes%rowtype; v_other public.qorpera_surface_changes%rowtype; v jsonb;
begin
	perform pg_temp.tr_two_wait();
	select change.* into v_shop from public.qorpera_surface_changes as change where change.id = (pg_temp.tr_hand_in('shop')).change_id;
	set local session_replication_role = replica;
	update public.qorpera_thread_hand_ins set state = 'sent_back' where change_id = v_shop.id;
	set local session_replication_role = origin;
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	select change.* into v_shop from public.qorpera_surface_changes as change where change.id = v_shop.id;
	v := public.qorpera_change_decided(v_shop);
	perform pg_temp.base_assert(v_shop.status = 'discarded' and v ->> 'how' = 'dropped' and v ->> 'with' = 'agent' and v ->> 'byUserId' = pg_temp.cis_dana()::text and public.qorpera_hand_in_answered(v_shop.id) is null,
		'3: what fell because she ended the agent is no no of hers: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set dropped_with = null, dropped_by_user_id = null where id = v_shop.id returning * into v_shop;
	set local session_replication_role = origin;
	v := public.qorpera_change_decided(v_shop);
	perform pg_temp.base_assert(v ->> 'how' = 'dropped' and v -> 'byUserId' = 'null' and v -> 'with' = 'null', '3: and of an older one nobody is named: ' || v::text);
end $$;
rollback to savepoint lw_ready;

do $$
declare v_mail uuid := extensions.gen_random_uuid(); v jsonb; v_waits uuid; v_box public.qorpera_company_mailboxes%rowtype; v_day jsonb; v_rule uuid := extensions.gen_random_uuid(); v_sent jsonb; v_send uuid := extensions.gen_random_uuid(); v_talk text; v_again jsonb; v_retry uuid := extensions.gen_random_uuid(); v_review public.qorpera_action_reviews%rowtype;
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
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set created_at = clock_timestamp() - interval '3 days' where id = v_waits;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lw_letters() #>> '{letters,0,letterId}' = v_waits::text, '6: also when it has waited longer than the others');
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_sent := pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, v_send, 'Your bike', E'Dear you,\nWe come on Thursday.'));
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, v_send, 'Your bike', 'Again')) = v_sent, '7: pressed again it is the same letter');
	perform pg_temp.lw_as(pg_temp.cis_dana());
	perform pg_temp.base_assert((select count(*) = 1 and bool_and(mail.member_user_id = pg_temp.cis_dana() and mail.body = E'Dear you,\nWe come on Thursday.' and mail.recipients_to = array['new@example.com']) from public.qorpera_company_mail_outbox as mail where mail.id = (v_sent ->> 'mailId')::uuid),
		'7: it went out as her own, with her words and nothing added');
	perform pg_temp.base_assert((select review.answer = 'deny' from public.qorpera_action_reviews as review where review.id = v_waits) and (select count(*) = 1 from public.qorpera_company_mail_outbox as mail where mail.recipients_to = array['new@example.com']), '7: and the agent''s own stays here');
	select string_agg(entry.says, '|') into v_talk from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.from_kind = 'member' and entry.wakes;
	perform pg_temp.base_assert(v_talk like 'I changed your letter to new@example.com and am sending it myself. Do not send yours.%We come on Thursday.%' and v_talk not like '%went out%', '7: the agent is told what went out instead: ' || coalesce(v_talk, 'nothing'));
	v := pg_temp.lw_letters(format('p_thread_id => %L', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'letters') as letter(value) where letter.value ->> 'letterId' = v_sent ->> 'mailId' and letter.value #>> '{why,kind}' = 'corrected' and letter.value #>> '{why,by}' is not null and letter.value ->> 'by' = letter.value #>> '{why,by}' and letter.value ->> 'threadId' = (pg_temp.tr_thread()).id::text),
		'7: and it stands among the letters of that agent, as corrected by her: ' || v::text);
	perform pg_temp.base_assert((select input.body #>> '{answer,note}' like 'I changed your letter to new@example.com and am sending it myself. Do not send yours.%We come on Thursday.%' and input.body #>> '{answer,answer}' = 'deny' from public.qorpera_session_inputs as input where input.client_input_id = v_send),
		'7: the answer on the card carries the same words, for an agent that has no thread');

	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = 'failed', settled_at = clock_timestamp() where id = (v_sent ->> 'mailId')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.tr_committed();
	perform public.qorpera_letters_pass(clock_timestamp());
	perform public.qorpera_letters_pass(clock_timestamp());
	select string_agg(entry.says, '|') into v_talk from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.says like 'My letter to new@example.com did not go out%';
	perform pg_temp.base_assert(v_talk is not null and v_talk not like '%|%', '8: when it does not go out the agent is told that, once: ' || coalesce(v_talk, 'nothing'));
	v_day := pg_temp.tr_dana(format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert((select need.value ->> 'sessionId' = v_sent ->> 'mailId' and need.value ->> 'what' = 'new@example.com' and v_day #> '{day,lettersOpen}' = 'true' from jsonb_array_elements(v_day -> 'needs') as need(value) where need.value ->> 'kind' = 'letter_failed'), '8: and she has it to solve: ' || (v_day ->> 'needs'));
	perform pg_temp.base_assert((select letter.value ->> 'retry' = 'new' and letter.value -> 'maybeSent' = 'false' and letter.value ->> 'state' = 'failed' from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'letterId' = v_sent ->> 'mailId'), '8: where the letter stands');
	insert into auth.users(id, email, raw_user_meta_data) values ('15410000-0000-4000-8000-000000000001', 'ida41@example.test', '{"name":"Ida"}');
	insert into public.qorpera_profile_members(profile_id, user_id, email, role) values (pg_temp.clp_company(), '15410000-0000-4000-8000-000000000001', 'ida41@example.test', 'owner');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', '15410000-0000-4000-8000-000000000001', format('select public.qorpera_answer_failed_letter(%L, %L, true)', v_sent ->> 'mailId', extensions.gen_random_uuid()))) <> 'ok',
		'8: an owner leaves it to her, as long as she is here');
	v_again := pg_temp.tr_dana(format('select public.qorpera_answer_failed_letter(%L, %L, true)', v_sent ->> 'mailId', v_retry));
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_answer_failed_letter(%L, %L, true)', v_sent ->> 'mailId', v_retry)) = v_again and v_again ->> 'mailId' <> v_sent ->> 'mailId'
		and (select mail.body = E'Dear you,\nWe come on Thursday.' and mail.status = 'pending' and mail.recipients_to = array['new@example.com'] from public.qorpera_company_mail_outbox as mail where mail.id = (v_again ->> 'mailId')::uuid)
		and (select count(*) = 2 from public.qorpera_company_mail_outbox as mail where mail.recipients_to = array['new@example.com']), '8: sent again it is one new letter with the same words, however often she presses');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_answer_failed_letter(%L, %L, false)', v_again ->> 'mailId', extensions.gen_random_uuid()))) <> 'ok', '8: one that is on its way waits for nobody');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = 'failed', settled_at = clock_timestamp() where id = (v_again ->> 'mailId')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.tr_dana(format('select public.qorpera_answer_failed_letter(%L, %L, false)', v_again ->> 'mailId', extensions.gen_random_uuid()));
	v_day := pg_temp.tr_dana(format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(not v_day -> 'needs' @> '[{"kind":"letter_failed"}]' and (select count(*) = 1 from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.says like '%I leave it at that%'), '8: left alone it waits no longer, and the agent knows');

	select review.* into v_review from public.qorpera_action_reviews as review where review.id = v_waits;
	v_review.run_id := extensions.gen_random_uuid();
	perform public.qorpera_letter_tells(v_review, pg_temp.cis_dana(), 'My letter did not go out.', true);
	perform pg_temp.base_assert((select count(*) = 1 and bool_and(input.completed_at is not null) from public.qorpera_session_inputs as input where input.session_id = v_review.card_session_id and input.body ->> 'text' = 'My letter did not go out.')
		and exists (select 1 from public.qorpera_session_events as event where event.session_id = v_review.card_session_id and event.body::text like '%My letter did not go out.%')
		and not exists (select 1 from public.qorpera_session_turn_requests as asked join public.qorpera_session_inputs as input on input.id = asked.input_id where input.body ->> 'text' = 'My letter did not go out.'),
		'8: an agent without a thread has the line in the conversation of its card, and nothing is started by it');
end $$;
rollback to savepoint lw_ready;

create function pg_temp.lw_corrected(p_call text, p_to text) returns uuid language plpgsql as $$
declare v_waits uuid; v jsonb;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	v_waits := pg_temp.lw_asks(p_call, p_to);
	v := pg_temp.tr_dana(format('select public.qorpera_send_letter_corrected(%L, %L, %L, %L)', v_waits, extensions.gen_random_uuid(), 'Your bike', 'We come on Thursday.'));
	perform pg_temp.tr_committed();
	return (v ->> 'mailId')::uuid;
end $$;
create function pg_temp.lw_tried(p_mail uuid, p_error text, p_retryable boolean) returns jsonb language plpgsql as $$
declare v_lease uuid := extensions.gen_random_uuid(); v jsonb;
begin
	update public.qorpera_company_mail_outbox set next_attempt_at = clock_timestamp() - interval '1 second' where id = p_mail and status in ('pending', 'retrying');
	v := (select item.value from jsonb_array_elements(public.qorpera_claim_company_mail(50, v_lease)) as item(value) where item.value ->> 'mailId' = p_mail::text);
	if p_error is not null then perform public.qorpera_fail_company_mail(p_mail, v_lease, p_error, p_retryable); end if;
	return v;
end $$;
create function pg_temp.lw_letter(p_mail uuid) returns jsonb language sql as $$
	select letter.value from jsonb_array_elements(pg_temp.lw_letters() -> 'letters') as letter(value) where letter.value ->> 'letterId' = p_mail::text
$$;
create function pg_temp.lw_need(p_mail uuid) returns text language sql as $$
	select coalesce((select need.value ->> 'kind' || ' ' || (need.value ->> 'what') from jsonb_array_elements(pg_temp.tr_dana(format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) -> 'needs') as need(value) where need.value ->> 'sessionId' = p_mail::text), 'nothing')
$$;
create function pg_temp.lw_answers(p_mail uuid, p_again boolean, p_sure boolean default false, p_press uuid default extensions.gen_random_uuid()) returns text language sql as $$
	select pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_answer_failed_letter(%L, %L, %L, %L)', p_mail, p_press, p_again, p_sure)))
$$;
create function pg_temp.lw_last_word() returns text language sql as $$ select entry.says from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.from_kind = 'member' order by entry.seq desc limit 1 $$;
create function pg_temp.lw_rows(p_to text) returns integer language sql as $$ select count(*)::integer from public.qorpera_company_mail_outbox as mail where mail.recipients_to = array[p_to] $$;

do $$
declare v_mail uuid; v jsonb; v_press uuid := extensions.gen_random_uuid(); v_new uuid;
begin
	perform pg_temp.lw_as(pg_temp.cis_dana());
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.lw_mailbox();
	perform pg_temp.tr_starts();

	v_mail := pg_temp.lw_corrected('a1', 'refused@example.com');
	v := pg_temp.lw_tried(v_mail, 'Invalid `to` field (422/validation_error)', false);
	perform pg_temp.base_assert(v is not null and (pg_temp.lw_letter(v_mail) @> '{"state":"failed","maybeSent":false,"retry":"new"}') and pg_temp.lw_need(v_mail) = 'letter_failed refused@example.com', '11: an address that was refused at once has heard nothing: ' || pg_temp.lw_letter(v_mail)::text);
	perform public.qorpera_letters_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.lw_last_word() like 'My letter to refused@example.com did not go out, so they have heard nothing from us.%', '11: and the agent is told that: ' || pg_temp.lw_last_word());
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, true) = 'ok' and pg_temp.lw_rows('refused@example.com') = 2, '11: sent again it is a new letter');

	v_mail := pg_temp.lw_corrected('b1', 'quiet@example.com');
	perform pg_temp.lw_tried(v_mail, 'The request timed out', true);
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) @> '{"state":"sending","maybeSent":false,"retry":null}' and pg_temp.lw_need(v_mail) = 'nothing', '12: as long as it is tried again nobody has to do anything');
	update public.qorpera_company_mail_outbox set attempt_count = 7 where id = v_mail;
	perform pg_temp.lw_tried(v_mail, 'The request timed out', true);
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) @> '{"state":"failed","maybeSent":true,"retry":"same"}' and pg_temp.lw_need(v_mail) = 'letter_unsure quiet@example.com', '12: after tries without an answer nobody knows: ' || pg_temp.lw_letter(v_mail)::text);
	perform public.qorpera_letters_pass(clock_timestamp());
	perform pg_temp.base_assert(pg_temp.lw_last_word() like 'My letter to quiet@example.com may have reached them or not:%' and pg_temp.lw_last_word() not like '%heard nothing%', '12: and the agent is told no more than that: ' || pg_temp.lw_last_word());
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, true, false, v_press) = 'ok' and pg_temp.lw_answers(v_mail, true, false, v_press) = 'ok' and pg_temp.lw_rows('quiet@example.com') = 1, '12: sent again it is the same letter, so that its key holds');
	v := pg_temp.lw_tried(v_mail, 'The address is refused now (422/validation_error)', false);
	perform pg_temp.base_assert(v ->> 'mailId' = v_mail::text and v ->> 'attemptCount' = '2' and v ->> 'text' = 'We come on Thursday.' and pg_temp.lw_letter(v_mail) @> '{"maybeSent":true,"retry":"same"}', '12: a later no says nothing of the try without an answer: ' || v::text);

	update public.qorpera_company_mail_outbox set created_at = clock_timestamp() - interval '19 hours 59 minutes' where id = v_mail;
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) ->> 'retry' = 'same', '13: so long the key is safe');
	update public.qorpera_company_mail_outbox set created_at = clock_timestamp() - interval '20 hours 1 minute' where id = v_mail;
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) ->> 'retry' = 'ask' and pg_temp.lw_answers(v_mail, true) like '55000%' and pg_temp.lw_rows('quiet@example.com') = 1, '13: later the press asks first, and nothing goes without that yes: ' || pg_temp.lw_answers(v_mail, true));
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, true, true) = 'ok' and pg_temp.lw_rows('quiet@example.com') = 2, '13: with it a new letter goes');

	v_mail := pg_temp.lw_corrected('d1', 'left@example.com');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 8, settled_at = clock_timestamp() where id = v_mail;
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, false) = 'ok' and pg_temp.lw_need(v_mail) = 'nothing' and pg_temp.lw_last_word() like 'Nobody knows whether my letter to left@example.com reached them, and I leave it at that.%', '14: left alone the agent is not told that they heard nothing: ' || pg_temp.lw_last_word());

	v_mail := pg_temp.lw_corrected('c1', 'old@example.com');
	set local session_replication_role = replica;
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 8, created_at = clock_timestamp() - interval '60 days', settled_at = clock_timestamp() - interval '60 days' where id = v_mail;
	insert into public.qorpera_company_mail_outbox(profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, attempt_count, thread, settled_at)
	select mail.profile_id, mail.environment_id, mail.mailbox_id, pg_temp.lw_run(), 'many' || n, extensions.gen_random_uuid(), 'Answers', array['many@example.com'], 'One of many', 'Hello.', 'sent', 1, repeat('m', 43), clock_timestamp()
	from public.qorpera_company_mail_outbox as mail cross join generate_series(1, 120) as n where mail.id = v_mail;
	set local session_replication_role = origin;
	v_new := pg_temp.lw_asks('w9', 'first@example.com');
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set created_at = clock_timestamp() - interval '3 days' where id = v_new;
	set local session_replication_role = origin;
	v := pg_temp.lw_letters() -> 'letters';
	perform pg_temp.base_assert(jsonb_array_length(v) = 100 and v #>> '{0,letterId}' = v_new::text and v #>> '{1,letterId}' = v_mail::text and v #>> '{1,retry}' = 'ask', '14: whatever waits for her stands first, behind however many others and however old: ' || (v #>> '{0,to}') || (v #>> '{1,to}'));
	set local session_replication_role = replica;
	delete from public.qorpera_company_mail_outbox where recipients_to = array['many@example.com'];
	set local session_replication_role = origin;
	perform pg_temp.lw_as(pg_temp.cis_dana());

	v_mail := pg_temp.lw_corrected('e1', 'paused@example.com');
	update public.qorpera_event_hooks set status = 'paused' where purpose = 'mail' and profile_id = pg_temp.clp_company();
	perform pg_temp.lw_tried(v_mail, null, null);
	perform pg_temp.base_assert((select mail.status = 'cancelled' from public.qorpera_company_mail_outbox as mail where mail.id = v_mail) and pg_temp.lw_letter(v_mail) @> '{"state":"failed","maybeSent":false,"retry":"new"}' and pg_temp.lw_need(v_mail) = 'letter_failed paused@example.com', '15: one that fell with its paused mailbox is not lost without a word: ' || pg_temp.lw_need(v_mail));
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, true) like '0A000%', '15: and goes nowhere before the mailbox is back');
	update public.qorpera_company_mail_outbox set attempt_count = 2 where id = v_mail;
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) ->> 'retry' = 'same' and pg_temp.lw_answers(v_mail, true) like '0A000%', '15: nor does the same letter');
	update public.qorpera_company_mail_outbox set body = null where id = v_mail;
	perform pg_temp.base_assert(pg_temp.lw_letter(v_mail) ->> 'retry' = 'gone' and pg_temp.lw_need(v_mail) like 'letter_unsure %' and pg_temp.lw_answers(v_mail, true) like '55000%' and pg_temp.lw_answers(v_mail, false) = 'ok', '15: one whose words are gone still waits for a word');
	update public.qorpera_event_hooks set status = 'active' where purpose = 'mail' and profile_id = pg_temp.clp_company();

	v_mail := pg_temp.lw_corrected('f1', 'heir@example.com');
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('h', 43), 'profile_id', mail.profile_id, 'environment_id', mail.environment_id, 'mailbox_id', mail.mailbox_id,
		'received_at', clock_timestamp() - interval '1 hour', 'from_address', 'heir@example.com', 'from_name', 'Henry', 'subject', 'Hello', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb, 'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*
	from public.qorpera_company_mail_outbox as mail where mail.id = v_mail;
	update public.qorpera_company_mail_outbox set status = 'failed', settled_at = clock_timestamp() where id = v_mail;
	update public.qorpera_letter_corrections set by_user_id = extensions.gen_random_uuid(), words_by = 'Kim' where mail_id = v_mail;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.lw_need(v_mail) = 'letter_failed Henry', '16: once who wrote it has left, it waits for an admin, and by the name they signed with: ' || pg_temp.lw_need(v_mail));
	perform pg_temp.base_assert(pg_temp.lw_answers(v_mail, true) = 'ok', '16: who sends it again');
	select correction.mail_id into v_new from public.qorpera_letter_corrections as correction where correction.words_by = 'Kim';
	v := pg_temp.lw_letter(v_new);
	perform pg_temp.base_assert(v_new <> v_mail and v ->> 'by' = 'Kim' and v #>> '{why,by}' = 'Kim' and v ->> 'sentBy' = (select member.display_name from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.cis_dana()),
		'16: the words stay Kim''s, and who sent them stands beside: ' || v::text);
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
