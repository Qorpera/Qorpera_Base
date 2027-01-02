-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.mr_saved(p_result jsonb) returns void language sql as $$
	select pg_temp.base_assert(p_result #>> '{units,0,outcome}' = 'saved', 'the routine is saved: ' || p_result::text)
$$;
create function pg_temp.mr_routine(p_status text default 'active') returns void language plpgsql as $$
declare v_path constant text := 'QorperaOS/agents/alice/routines/post.md'; v_parse constant jsonb := jsonb_build_object('kind', 'routine', 'id', '15520000-0000-4000-8000-0000000000e1', 'title', 'Answers the post', 'status', p_status,
	'trigger', jsonb_build_object('when', 'event', 'hook', current_setting('qorpera_test.mr_hook'), 'only', null), 'timezone', 'Europe/Copenhagen', 'ends', null, 'runs', null, 'quiet', null, 'effort', 'medium', 'reply', 'optional',
	'conclusion', null, 'instructions', 'Answer every letter.');
begin
	perform pg_temp.mr_saved(pg_temp.base_commit(pg_temp.base_owner(), 'mail-routine-' || p_status, jsonb_build_array(pg_temp.base_write(v_path, 'routine', E'---\n' || v_parse::text || E'\n---\n', v_parse, pg_temp.base_version(v_path)))));
end $$;
create function pg_temp.mr_letter(p_n integer, p_from text, p_automated boolean default false) returns uuid language sql as $$
	select (public.qorpera_receive_mail('15520000-0000-4000-8000-' || lpad(p_n::text, 12, '0'), array['hej.cykler@mail.example.test'],
		(jsonb_build_object('schema', 'qorpera.mail/v1', 'emailId', '15520000-0000-4000-8000-' || lpad(p_n::text, 12, '0'), 'subject', 'Letter ' || p_n, 'from', p_from, 'to', jsonb_build_array('hej.cykler@mail.example.test'),
			'automated', p_automated, 'messageId', '<' || p_n || '@mail.example.test>', 'text', 'My bike is broken.', 'authentication', '{"spf":"pass","dkim":"pass","dmarc":"pass"}'::jsonb))::text) #>> '{results,0,deliveryId}')::uuid
$$;
create function pg_temp.mr_wakes() returns text language plpgsql as $$
declare v jsonb; v_before integer := (select count(*) from public.qorpera_wake_occurrences where routine_id = '15520000-0000-4000-8000-0000000000e1');
	v_due boolean; v_environment uuid := (select environment_id from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company());
begin
	v_due := pg_temp.cis_service('select public.qorpera_folder_event_wakes_due()') -> 'items' @> jsonb_build_array(jsonb_build_object('environment_id', v_environment));
	v := pg_temp.cis_service(format('select public.qorpera_folder_event_wakes_company(%L)', v_environment));
	perform pg_temp.base_assert(v ->> 'state' = 'done', 'the step is done: ' || v::text);
	return format('%s%s', case when v_due then 'due, ' end, (select count(*) from public.qorpera_wake_occurrences where routine_id = '15520000-0000-4000-8000-0000000000e1') - v_before);
end $$;
create function pg_temp.mr_taken() returns text language sql as $$
	select coalesce(string_agg(letter.subject, ', ' order by letter.subject), 'none') from public.qorpera_event_wake_deliveries as taken join public.qorpera_mail_received as letter on letter.delivery_id = taken.delivery_id
	where taken.routine_id = '15520000-0000-4000-8000-0000000000e1'
$$;
create function pg_temp.mr_threads_see() returns text language sql as $$
	select coalesce(string_agg(letter.value ->> 'subject', ', ' order by letter.value ->> 'subject'), 'none') from jsonb_array_elements(public.qorpera_threads_letters(pg_temp.clp_company(), 50)) as letter(value)
$$;
create function pg_temp.mr_ready() returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
	update public.qorpera_event_intake_settings set enabled = true, public_url = 'https://intake.example.test';
	perform pg_temp.cis_member((pg_temp.base_owner() ->> 'userId')::uuid, format('select to_jsonb(public.qorpera_create_company_mailbox(%L, %L, ''hej.cykler'', ''Customers''))', pg_temp.clp_company(), pg_temp.cwf_environment()));
	perform set_config('qorpera_test.mr_hook', (select mailbox.hook_id::text from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.local_part = 'hej.cykler'), true);
	perform pg_temp.mr_routine();
	perform pg_temp.base_claims('service_role');
end $$;
create function pg_temp.mr_outside(p_first integer, p_last integer) returns void language sql as $$
	select pg_temp.base_assert(pg_temp.mr_letter(n, format('Customer %s <customer%s@example.org>', n, n)) is not null, 'letter ' || n || ' arrives') from generate_series(p_first, p_last) as n
$$;
-- WHY: only the clock is moved, by moving what has happened back.
create function pg_temp.mr_ago(p_by interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_mail_received set received_at = received_at - p_by where profile_id = pg_temp.clp_company();
	update public.qorpera_event_deliveries set received_at = received_at - p_by, verified_at = verified_at - p_by where profile_id = pg_temp.clp_company();
	update public.qorpera_thread_rounds set started_at = started_at - p_by;
	update public.qorpera_event_listener_cursors set activated_at = activated_at - p_by, taken_before = taken_before - p_by where profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
end $$;
create function pg_temp.mr_read() returns text language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences%rowtype; v jsonb;
begin
	select * into strict v_wake from public.qorpera_wake_occurrences where routine_id = '15520000-0000-4000-8000-0000000000e1' and status = 'queued';
	v := public.qorpera_event_wake_payload(v_wake, 65536);
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where id = v_wake.id;
	perform pg_temp.base_assert(v ->> 'more' = '0', 'nothing more waits: ' || v::text);
	return pg_temp.mr_taken();
end $$;
create function pg_temp.mr_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
select pg_temp.mr_ready();
savepoint mr_start;

do $$
declare v_binding jsonb; v_turn jsonb;
begin
	perform pg_temp.mr_outside(1, 1);
	perform pg_temp.mr_is('1: the threads are told of it', pg_temp.mr_threads_see(), 'Letter 1');
	perform pg_temp.mr_is('1: so no routine is woken for it', pg_temp.mr_wakes(), '0');
	perform pg_temp.mr_letter(2, 'Shop <noreply@example.org>', true);
	perform pg_temp.mr_letter(3, 'Dana <' || (select account.email from auth.users as account where account.id = pg_temp.cis_dana()) || '>');
	perform pg_temp.mr_is('1: an automated letter and one from a member are not for the threads', pg_temp.mr_threads_see(), 'Letter 1');
	perform pg_temp.mr_is('1: they wake the routine as always', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('1: and it gets those two, not the other', pg_temp.mr_read(), 'Letter 2, Letter 3');
	v_binding := pg_temp.tr_starts();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn #>> '{letters,0,subject}' = 'Letter 1' and jsonb_array_length(v_turn -> 'letters') = 1, '2: the round has it: ' || (v_turn -> 'letters')::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.mr_ago('3 hours');
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.mr_is('2: what a thread was told of stays theirs, also hours later and with the thread at rest', pg_temp.mr_wakes(), '0');
	perform pg_temp.mr_outside(4, 4);
	perform pg_temp.mr_is('3: with no thread at work, a letter goes where it went', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('3: that one alone', pg_temp.mr_read(), 'Letter 2, Letter 3, Letter 4');
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.mr_outside(5, 5);
	perform pg_temp.mr_is('3: at work again, the next one is theirs', pg_temp.mr_wakes(), '0');
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.mr_is('3: and when the last thread ends before it has read it, the routine gets it', pg_temp.mr_wakes(), 'due, 1');
end $$;
rollback to savepoint mr_start;

do $$
begin
	perform pg_temp.mr_outside(1, 1);
	perform pg_temp.mr_ago('3 minutes');
	perform pg_temp.mr_letter(2, 'Shop <noreply@example.org>', true);
	perform pg_temp.mr_is('4: the routine is woken for the other one', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('4: and gets that', pg_temp.mr_read(), 'Letter 2');
	perform pg_temp.mr_is('4: then nothing waits', pg_temp.mr_wakes(), '0');
	perform pg_temp.mr_ago('56 minutes');
	perform pg_temp.mr_is('4: for an hour it waits for a round', pg_temp.mr_wakes(), '0');
	perform pg_temp.mr_ago('2 minutes');
	perform pg_temp.mr_is('4: when none came, the routine gets it, though it has looked past it since', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('4: with what it had', pg_temp.mr_read(), 'Letter 1, Letter 2');
end $$;
rollback to savepoint mr_start;

do $$
declare v_binding jsonb; v_turn jsonb; v_told text;
begin
	perform pg_temp.mr_outside(1, 8);
	perform pg_temp.mr_is('5: eight letters are theirs', pg_temp.mr_wakes(), '0');
	perform pg_temp.mr_outside(9, 9);
	perform pg_temp.mr_letter(10, 'Shop <noreply@example.org>', true);
	perform pg_temp.mr_is('5: of nine, a round is told of eight', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('5: so the routine gets the oldest', pg_temp.mr_read(), 'Letter 1, Letter 10');
	v_binding := pg_temp.tr_starts();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	select string_agg(letter.value ->> 'subject', ', ' order by letter.value ->> 'subject') into v_told from jsonb_array_elements(v_turn -> 'letters') as letter(value);
	perform pg_temp.mr_is('5: and the round the others', v_told, 'Letter 2, Letter 3, Letter 4, Letter 5, Letter 6, Letter 7, Letter 8, Letter 9');
	perform pg_temp.mr_outside(11, 20);
	perform pg_temp.mr_ago('3 hours');
	perform pg_temp.mr_is('5: letters after a round began are for the next one, and after an hour without one all ten are the routine''s', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('5: and none of those the round was told of', pg_temp.mr_read(), 'Letter 1, Letter 10, Letter 11, Letter 12, Letter 13, Letter 14, Letter 15, Letter 16, Letter 17, Letter 18, Letter 19, Letter 20');
end $$;
rollback to savepoint mr_start;

do $$
declare v text;
begin
	select string_agg(format('%s: %s (%s)', listed.agent, listed.routine, listed.mailbox), '; ') into v from public.qorpera_threads_mail_routines(pg_temp.clp_company()) as listed;
	perform pg_temp.mr_is('6: the look names the routine, its agent and the mailbox', v, 'Alice: Answers the post (hej.cykler@mail.example.test)');
	perform pg_temp.mr_routine('paused');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_threads_mail_routines(pg_temp.clp_company())), '6: not one that is paused');
end $$;
rollback to savepoint mr_start;

do $$
begin
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.mr_outside(1, 1);
	perform pg_temp.mr_is('7: with threads switched off again, a letter wakes the routine', pg_temp.mr_wakes(), 'due, 1');
end $$;
rollback to savepoint mr_start;

do $$
begin
	delete from public.qorpera_threads where profile_id = pg_temp.clp_company();
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.mr_outside(1, 2);
	perform pg_temp.mr_letter(3, 'Shop <noreply@example.org>', true);
	perform pg_temp.mr_is('8: without threads, every letter wakes the routine', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('8: and it gets them all', pg_temp.mr_read(), 'Letter 1, Letter 2, Letter 3');
	perform pg_temp.mr_is('8: then nothing waits', pg_temp.mr_wakes(), '0');
end $$;
