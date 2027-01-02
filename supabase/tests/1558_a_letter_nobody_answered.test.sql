-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"
create function pg_temp.lu_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.lu_owner() returns uuid language sql as $$ select (pg_temp.base_owner() ->> 'userId')::uuid $$;
create function pg_temp.lu_box(p_name text) returns void language sql as $$
	select pg_temp.cis_member(pg_temp.lu_owner(), format('select to_jsonb(public.qorpera_create_company_mailbox(%L, %L, %L, ''Customers''))', pg_temp.clp_company(), pg_temp.cwf_environment(), p_name))::text::void
$$;
create function pg_temp.lu_letter(p_n integer, p_from text, p_more jsonb default '{}', p_box text default 'hej.base') returns uuid language plpgsql as $$
declare v jsonb; v_id constant text := '15580000-0000-4000-8000-' || lpad(p_n::text, 12, '0'); v_to constant text := p_box || '@mail.example.test';
begin
	perform pg_temp.base_claims('service_role');
	v := public.qorpera_receive_mail(v_id, array[v_to], (jsonb_build_object('schema', 'qorpera.mail/v1', 'emailId', v_id, 'subject', 'Letter ' || p_n, 'from', p_from, 'to', jsonb_build_array(v_to),
		'automated', false, 'messageId', '<' || p_n || '@mail.example.test>', 'text', 'My bike is broken.', 'authentication', '{"spf":"pass","dkim":"pass","dmarc":"pass"}'::jsonb) || p_more)::text);
	perform pg_temp.base_assert(v #>> '{results,0,outcome}' = 'accepted', 'letter ' || p_n || ' arrives: ' || v::text);
	return (v #>> '{results,0,deliveryId}')::uuid;
end $$;
create function pg_temp.lu_thread(p_n integer) returns text language sql as $$
	select letter.thread_id from public.qorpera_mail_received as letter where letter.subject = 'Letter ' || p_n
$$;
create function pg_temp.lu_lines(p_after interval default '4 hours', p_user uuid default pg_temp.lu_owner()) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	v := public.qorpera_company_needs(pg_temp.clp_company(), p_user, clock_timestamp() + p_after);
	perform pg_temp.base_claims('service_role');
	return (select coalesce(jsonb_agg(line.value order by line.value ->> 'what'), '[]') from jsonb_array_elements(v) as line(value) where line.value ->> 'kind' = 'letter_unanswered');
end $$;
create function pg_temp.lu(p_after interval default '4 hours', p_user uuid default pg_temp.lu_owner()) returns text language sql as $$
	select coalesce(string_agg(format('%s: %s (%s)', line.value ->> 'title', line.value ->> 'what', line.value ->> 'count'), ', ' order by line.value ->> 'what'), 'none') from jsonb_array_elements(pg_temp.lu_lines(p_after, p_user)) as line(value)
$$;
create function pg_temp.lu_puts(p_n integer, p_action text) returns void language sql as $$
	select pg_temp.cis_member(pg_temp.lu_owner(), format('select public.qorpera_member_mail_update_threads(%L, array[%L], %L)', pg_temp.cwf_environment(), pg_temp.lu_thread(p_n), p_action))::text::void
$$;
create function pg_temp.lu_answers(p_n integer, p_send integer) returns void language sql as $$
	select pg_temp.cis_member(pg_temp.lu_owner(), format('select public.qorpera_send_member_mail(%L, %L::jsonb)', pg_temp.cwf_environment(), jsonb_build_object('sendId', '15580000-0000-4000-8000-' || lpad((1000 + p_send)::text, 12, '0'),
		'from', 'hej.base@mail.example.test', 'to', jsonb_build_array('anna@example.org'), 'subject', 'Re: Letter ' || p_n, 'text', 'We fix it.',
		'replyTo', jsonb_build_object('kind', 'received', 'id', (select letter.delivery_id from public.qorpera_mail_received as letter where letter.subject = 'Letter ' || p_n)))))::text::void
$$;
select pg_temp.base_claims('service_role');
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
update public.qorpera_event_intake_settings set enabled = true, public_url = 'https://intake.example.test';
select pg_temp.lu_box('hej.base');
select pg_temp.lu_box('salg.base');
savepoint lu_start;

do $$
declare v_line jsonb; v_role record;
begin
	perform pg_temp.lu_letter(1, 'Anna <anna@example.org>');
	perform pg_temp.lu_is('1: not before four hours', pg_temp.lu('3 hours 59 minutes'), 'none');
	v_line := pg_temp.lu_lines() -> 0;
	perform pg_temp.lu_is('1: then one line, as the page reads it', (v_line - 'since')::text, jsonb_build_object('kind', 'letter_unanswered', 'title', 'Anna', 'what', 'Letter 1', 'count', 1, 'surfaceSlug', null, 'surfaceTitle', null,
		'sessionId', null, 'conversationId', null, 'staffAgentId', null, 'mailThread', pg_temp.lu_thread(1))::text);
	perform pg_temp.base_assert((v_line ->> 'since')::timestamptz = (select received_at from public.qorpera_mail_received where subject = 'Letter 1'), '1: since it came');
	perform pg_temp.lu_is('1: for fourteen days', pg_temp.lu('13 days 23 hours') || ', ' || pg_temp.lu('14 days 1 minute'), 'Anna: Letter 1 (1), none');

	for v_role in select * from (values ('owner', 'Anna: Letter 1 (1)'), ('admin', 'Anna: Letter 1 (1)'), ('contributor', 'none'), ('viewer', 'none')) as listed(role, sees) loop
		update public.qorpera_profile_members set role = v_role.role::public.qorpera_profile_role where profile_id = pg_temp.clp_company() and user_id = pg_temp.cwf_member();
		perform pg_temp.lu_is('2: ' || v_role.role, pg_temp.lu('4 hours', pg_temp.cwf_member()), v_role.sees);
	end loop;

	perform pg_temp.lu_letter(2, 'Anna B <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"]}');
	perform pg_temp.lu_is('3: who writes again has one line, with the newest', pg_temp.lu(), 'Anna B: Letter 2 (2)');
	perform pg_temp.base_assert((pg_temp.lu_lines() #>> '{0,since}')::timestamptz = (select received_at from public.qorpera_mail_received where subject = 'Letter 1'), '3: and has waited since the first');
end $$;
rollback to savepoint lu_start;

do $$
begin
	perform pg_temp.lu_letter(1, 'Shop <noreply@example.org>', '{"automated": true}');
	perform pg_temp.lu_letter(2, 'News <news@example.org>', '{"listUnsubscribe": "<https://example.org/off>"}');
	perform pg_temp.lu_letter(3, 'Owner <' || (select account.email from auth.users as account where account.id = pg_temp.lu_owner()) || '>');
	perform pg_temp.lu_letter(4, 'Sales <Salg.Base@mail.example.test>');
	perform pg_temp.lu_letter(5, 'Noise <noise@example.net>');
	perform pg_temp.lu_letter(6, 'Bo <bo@example.org>', '{}', 'salg.base');
	perform pg_temp.lu_letter(8, 'Info <info@example.org>', '{"automated": true, "precedence": "list", "listId": "<info.example.org>"}');
	perform pg_temp.lu_is('4: nothing a machine sent, no newsletter, nobody of the company itself', pg_temp.lu(), 'Noise: Letter 5 (1), Bo: Letter 6 (1)');
	perform pg_temp.cis_member(pg_temp.lu_owner(), format('select public.qorpera_member_mail_block_sender(%L, %L, false)', pg_temp.cwf_environment(), 'noise@example.net'));
	perform pg_temp.lu_is('4: nor a blocked sender', pg_temp.lu(), 'Bo: Letter 6 (1)');
	perform pg_temp.lu_letter(7, 'Codes <codes@example.org>');
	set local session_replication_role = replica;
	update public.qorpera_mail_received set account = '{"unknown": true}' where subject = 'Letter 7';
	set local session_replication_role = origin;
	perform pg_temp.lu_is('4: nor one with a code for an account', pg_temp.lu(), 'Bo: Letter 6 (1)');
	set local session_replication_role = replica;
	insert into public.qorpera_google_mailboxes select (jsonb_populate_record(null::public.qorpera_google_mailboxes, to_jsonb(mailbox) || jsonb_build_object('mailbox_id', mailbox.id, 'address', 'salg@example.com', 'state', 'live', 'imported_at', clock_timestamp(), 'paused', false, 'secret_id', extensions.gen_random_uuid(),
		'secret_owned', false, 'brought_in', 0, 'import_count', 0, 'gap', false, 'capped', false, 'resume_pending', false, 'resume_count', 0, 'attempts', 0, 'due_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*
	from public.qorpera_company_mailboxes as mailbox where mailbox.local_part = 'salg.base';
	set local session_replication_role = origin;
	perform pg_temp.lu_is('4: nor a mailbox kept in Gmail, where an answer may not be seen here', pg_temp.lu(), 'none');
end $$;
rollback to savepoint lu_start;

do $$
declare v_talk jsonb; v_arguments text;
begin
	perform pg_temp.lu_letter(1, 'Anna <anna@example.org>');
	perform pg_temp.lu_answers(1, 1);
	perform pg_temp.lu_is('5: a member''s answer takes the line away', pg_temp.lu(), 'none');
	update public.qorpera_company_mail_outbox set status = 'failed', settled_at = clock_timestamp(), last_error = 'The address does not exist' where status = 'pending';
	perform pg_temp.lu_is('5: one that did not go out brings it back', pg_temp.lu(), 'Anna: Letter 1 (1)');
	perform pg_temp.lu_answers(1, 2);
	perform pg_temp.lu_letter(2, 'Anna <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"]}');
	perform pg_temp.lu_is('5: what she writes afterwards is a new one', pg_temp.lu(), 'Anna: Letter 2 (1)');
	perform pg_temp.base_assert((pg_temp.lu_lines() #>> '{0,since}')::timestamptz = (select received_at from public.qorpera_mail_received where subject = 'Letter 2'), '5: and has waited since then');

	perform pg_temp.lu_letter(21, 'Anna <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"], "automated": true, "precedence": "list", "listId": "<info.example.org>", "listUnsubscribe": "<https://example.org/off>"}');
	perform pg_temp.lu_is('5: one who writes from a group address is a person where the company has written', pg_temp.lu(), 'Anna: Letter 21 (2)');
	perform pg_temp.lu_letter(22, 'Anna <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"], "automated": true, "listId": "<info.example.org>", "autoSubmitted": "auto-replied"}');
	perform pg_temp.lu_letter(23, 'Anna <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"], "automated": true, "listId": "<info.example.org>", "precedence": "bulk"}');
	perform pg_temp.lu_letter(24, 'Anna <anna@example.org>', '{"inReplyTo": "<1@mail.example.test>", "references": ["<1@mail.example.test>"], "automated": true}');
	perform pg_temp.lu_is('5: but what answers by itself is not, through a list or without', pg_temp.lu(), 'Anna: Letter 21 (2)');
	set local session_replication_role = replica;
	update public.qorpera_event_deliveries set received_at = received_at - interval '8 days', verified_at = verified_at - interval '8 days';
	set local session_replication_role = origin;
	perform public.qorpera_purge_event_deliveries();
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_event_deliveries where body is not null), '5: after a week the letters'' own headers are cleared');
	perform pg_temp.lu_is('5: and she stands there all the same', pg_temp.lu(), 'Anna: Letter 21 (2)');
	set local session_replication_role = replica;
	delete from public.qorpera_mail_received where subject in ('Letter 21', 'Letter 22', 'Letter 23', 'Letter 24');
	set local session_replication_role = origin;

	perform pg_temp.lu_puts(2, 'archive');
	perform pg_temp.lu_is('6: one that is archived is done with', pg_temp.lu(), 'none');
	perform pg_temp.lu_puts(2, 'unarchive');
	perform pg_temp.lu_is('6: and not when it is taken out again', pg_temp.lu(), 'Anna: Letter 2 (1)');
	perform pg_temp.lu_puts(2, 'trash');
	perform pg_temp.lu_is('6: nor is one thrown away', pg_temp.lu(), 'none');
	perform pg_temp.lu_letter(3, 'Anna <anna@example.org>', '{"inReplyTo": "<2@mail.example.test>", "references": ["<1@mail.example.test>"]}');
	perform pg_temp.lu_is('6: she writes again', pg_temp.lu(), 'Anna: Letter 3 (2)');

	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Answer her');
	v_arguments := jsonb_build_object('from', 'hej.base@mail.example.test', 'to', jsonb_build_array('anna@example.org'), 'subject', 'Re: Letter 3', 'text', 'We fix it.',
		'inReplyTo', (select letter.delivery_id from public.qorpera_mail_received as letter where letter.subject = 'Letter 3'))::text;
	perform public.qorpera_record_action_review(v_talk, jsonb_build_object('callId', 'answer', 'tool', 'send_mail', 'effect', 'external', 'argumentSha256', encode(extensions.digest(v_arguments, 'sha256'), 'hex'),
		'action', jsonb_build_object('title', 'Send an email', 'target', 'anna@example.org', 'details', jsonb_build_object('subject', 'Re: Letter 3'), 'arguments', v_arguments),
		'decision', 'ask', 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'A customer gets it.', 'proposedRule', null, 'reviewerModel', 'reviewer-fixture'));
	perform pg_temp.lu_is('7: an answer that waits for a yes has its own line', pg_temp.lu(), 'none');
	update public.qorpera_action_reviews set answer = 'deny', answered_at = clock_timestamp(), answered_by_user_id = pg_temp.lu_owner() where tool_name = 'send_mail' and answer is null;
	perform pg_temp.lu_is('7: with a no nobody has answered her', pg_temp.lu(), 'Anna: Letter 3 (2)');
end $$;
rollback to savepoint lu_start;

do $$
declare v_parse jsonb; v_wake public.qorpera_wake_occurrences%rowtype; v_binding jsonb; v_ends text;
begin
	v_parse := jsonb_build_object('kind', 'routine', 'id', '15580000-0000-4000-8000-0000000000e1', 'title', 'Answers the post', 'status', 'active', 'trigger', jsonb_build_object('when', 'event',
		'hook', (select mailbox.hook_id from public.qorpera_company_mailboxes as mailbox where mailbox.local_part = 'hej.base'), 'only', null), 'timezone', 'Europe/Copenhagen', 'ends', null, 'runs', null, 'quiet', null,
		'effort', 'medium', 'reply', 'optional', 'conclusion', null, 'instructions', 'Answer every letter.');
	perform pg_temp.base_assert(pg_temp.base_commit(pg_temp.base_owner(), 'mail-routine-1558', jsonb_build_array(pg_temp.base_write('QorperaOS/agents/alice/routines/post.md', 'routine', E'---\n' || v_parse::text || E'\n---\n', v_parse)))
		#>> '{units,0,outcome}' = 'saved', 'a routine listens');
	perform pg_temp.lu_letter(1, 'Anna <anna@example.org>');
	perform pg_temp.lu_is('8: a routine that has not been woken has not read it', pg_temp.lu(), 'Anna: Letter 1 (1)');
	foreach v_ends in array array['completed', 'failed'] loop
		perform pg_temp.cis_service(format('select public.qorpera_folder_event_wakes_company(%L)', pg_temp.cwf_environment()));
		select * into strict v_wake from public.qorpera_wake_occurrences where routine_id = '15580000-0000-4000-8000-0000000000e1' and status = 'queued';
		v_binding := pg_temp.cwf_go(v_wake);
		perform public.qorpera_read_native_wake(v_binding);
		perform pg_temp.lu_is('8: an agent reads it', pg_temp.lu(), 'none');
		perform pg_temp.c4_end_job((v_binding ->> 'runId')::uuid, v_ends);
		perform pg_temp.lu_is('8: its run has ' || v_ends, pg_temp.lu(), case v_ends when 'completed' then 'none' else 'Bo: Letter 2 (1)' end);
		if v_ends = 'completed' then perform pg_temp.lu_letter(2, 'Bo <bo@example.org>'); end if;
	end loop;
end $$;
rollback to savepoint lu_start;

do $$
declare v jsonb;
begin
	perform pg_temp.lu_letter(1, 'Anna <anna@example.org>');
	set local session_replication_role = replica;
	update public.qorpera_mail_received set received_at = received_at - interval '5 hours';
	update public.qorpera_mail_threads set last_at = last_at - interval '5 hours', last_received_at = last_received_at - interval '5 hours';
	set local session_replication_role = origin;
	v := pg_temp.cis_member(pg_temp.lu_owner(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()));
	perform pg_temp.lu_is('9: it stands where the page reads it', (select string_agg(line.value ->> 'title', ', ') from jsonb_array_elements(v -> 'needs') as line(value) where line.value ->> 'kind' = 'letter_unanswered'), 'Anna');
	perform pg_temp.lu_is('9: and the link opens the conversation', pg_temp.cis_member(pg_temp.lu_owner(), format('select public.qorpera_member_mail_thread(%L, %L, null)', pg_temp.cwf_environment(),
		(select line.value ->> 'mailThread' from jsonb_array_elements(v -> 'needs') as line(value) where line.value ->> 'kind' = 'letter_unanswered'))) #>> '{messages,0,subject}', 'Letter 1');
end $$;
rollback to savepoint lu_start;

select pg_temp.base_assert((select count(*) = 3 from (values
	(E'and not session.is_internal and session.state in (''needs_input'', ''ready'', ''failed'')\n', E'and not session.is_internal and session.thread_id is null and session.state in (''needs_input'', ''ready'', ''failed'')\n'),
	(E'and public.qorpera_surface_turn_asked_by(held.itself) = p_user_id\n\t)\n', E'select ''agreement'', agreement.what,'),
	(E'\t\t\t(card.told ->> ''count'')::integer, null, null, null::uuid, (card.told ->> ''sessionId'')::uuid,\n', E'(card.told ->> ''count'')::integer - letters.waiting')) as draft(looks_for, leaves)
	cross join lateral (select pg_get_functiondef('public.qorpera_company_needs(uuid,uuid,timestamptz)'::regprocedure) as says) as needs
	where (char_length(needs.says) - char_length(replace(needs.says, draft.looks_for, ''))) / char_length(draft.looks_for) = 1 or position(draft.leaves in needs.says) > 0),
	'10: an older draft that goes live after this finds the text it looks for');
