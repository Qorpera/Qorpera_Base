-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.mr_saved(p_result jsonb) returns void language sql as $$
	select pg_temp.base_assert(p_result #>> '{units,0,outcome}' = 'saved', 'the routine is saved: ' || p_result::text)
$$;
create function pg_temp.mr_routine(p_status text default 'active', p_more jsonb default '{}') returns void language plpgsql as $$
declare v_path constant text := 'QorperaOS/agents/alice/routines/post.md'; v_parse constant jsonb := jsonb_build_object('kind', 'routine', 'id', '15520000-0000-4000-8000-0000000000e1', 'title', 'Answers the post', 'status', p_status,
	'trigger', jsonb_build_object('when', 'event', 'hook', current_setting('qorpera_test.mr_hook'), 'only', null), 'timezone', 'Europe/Copenhagen', 'ends', null, 'runs', null, 'quiet', null, 'effort', 'medium', 'reply', 'optional',
	'conclusion', null, 'instructions', 'Answer every letter.') || p_more;
begin
	perform pg_temp.mr_saved(pg_temp.base_commit(pg_temp.base_owner(), 'mail-routine-' || p_status || md5(p_more::text), jsonb_build_array(pg_temp.base_write(v_path, 'routine', E'---\n' || v_parse::text || E'\n---\n', v_parse, pg_temp.base_version(v_path)))));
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
	perform pg_temp.base_assert(v ->> 'state' in ('done', 'idle'), 'the step is done: ' || v::text);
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
create function pg_temp.mr_read(p_ends text default 'completed') returns text language plpgsql as $$
declare v_wake public.qorpera_wake_occurrences%rowtype; v_binding jsonb; v jsonb;
begin
	select * into strict v_wake from public.qorpera_wake_occurrences where routine_id = '15520000-0000-4000-8000-0000000000e1' and status = 'queued';
	v_binding := pg_temp.cwf_go(v_wake);
	v := public.qorpera_read_native_wake(v_binding);
	perform pg_temp.base_assert(v::text like '%Letter%', 'the run reads its letters: ' || v::text);
	perform pg_temp.c4_end_job((v_binding ->> 'runId')::uuid, p_ends);
	perform pg_temp.base_assert((select status = p_ends from public.qorpera_wake_occurrences where id = v_wake.id), 'the run ends: ' || (select status from public.qorpera_wake_occurrences where id = v_wake.id));
	return pg_temp.mr_taken();
end $$;
create function pg_temp.mr_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
select pg_temp.mr_ready();
create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '' as 'select true';
create function pg_temp.mr_has(p_letters jsonb) returns text language sql as $$
	select coalesce(string_agg(format('%s: %s', letter.value ->> 'subject', coalesce((letter.value #>> '{hasIt,agent}') || ', ' || (letter.value #>> '{hasIt,routine}'), case when letter.value ? 'hasIt' then 'nobody' else 'not said' end)),
		'; ' order by letter.value ->> 'subject'), 'none') from jsonb_array_elements(p_letters) as letter(value)
$$;
savepoint mr_start;

do $$
declare v_binding jsonb; v_turn jsonb; v text;
begin
	perform pg_temp.mr_outside(1, 2);
	perform pg_temp.mr_letter(3, 'Shop <noreply@example.org>', true);
	perform pg_temp.mr_is('1: threads are on, and every letter wakes the routine as always', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_is('1: it gets them all', pg_temp.mr_read(), 'Letter 1, Letter 2, Letter 3');
	v_binding := pg_temp.tr_starts();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.mr_is('1: a round hears of those from outside, and that somebody has them', pg_temp.mr_has(v_turn -> 'letters'), 'Letter 1: Alice, Answers the post; Letter 2: Alice, Answers the post');
	select string_agg(format('%s: %s (%s)', listed.agent, listed.routine, listed.mailbox), '; ') into v from public.qorpera_threads_mail_routines(pg_temp.clp_company()) as listed;
	perform pg_temp.mr_is('2: the look names the routine, its agent and the mailbox', v, 'Alice: Answers the post (hej.cykler@mail.example.test)');
	perform pg_temp.mr_routine('paused');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_threads_mail_routines(pg_temp.clp_company())), '2: not one that is paused');
	perform pg_temp.mr_outside(4, 4);
	perform pg_temp.mr_is('2: what it took is its own, and a new letter has nobody', pg_temp.mr_has(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'letters'), 'Letter 1: Alice, Answers the post; Letter 2: Alice, Answers the post; Letter 4: nobody');
	perform pg_temp.mr_is('2: and wakes nobody', pg_temp.mr_wakes(), '0');
end $$;
rollback to savepoint mr_start;

do $$
declare v_case record; v_got text;
begin
	perform pg_temp.mr_outside(1, 1);
	for v_case in select * from (values
		('a routine that was paused', 'update public.qorpera_cloud_routines set status = ''paused'''),
		('a routine that has ended', 'update public.qorpera_cloud_routines set expires_at = clock_timestamp() - interval ''1 day'''),
		('one that moved on', 'update public.qorpera_cloud_routines set current_version = current_version + 1'),
		('a mailbox whose hook is gone', 'update public.qorpera_event_hooks set status = ''removed'', removed_at = clock_timestamp()'),
		('an agent that has left', 'update public.qorpera_profile_staff set employment_status = ''archived'''),
		('a maker who has left', 'delete from public.qorpera_profile_members where user_id = (pg_temp.base_owner() ->> ''userId'')::uuid'),
		('a routine that must report and has no conversation', 'update public.qorpera_shared_sessions set status = ''closed'''),
		('a routine that listens for something else', 'update public.qorpera_cloud_routine_versions set triggers = jsonb_set(triggers, ''{0,only}'', ''["order.created"]'')'),
		('a conversation that was thrown away', 'update public.qorpera_mail_threads set trashed_at = clock_timestamp()'),
		('nothing at all', 'select 1')) as listed(what, change) loop
		begin
			set local session_replication_role = replica;
			if v_case.what like '%must report%' then
				update public.qorpera_cloud_routine_versions set triggers = jsonb_set(triggers, '{0,replyPolicy}', '"required"') where routine_id = '15520000-0000-4000-8000-0000000000e1';
			end if;
			execute v_case.change;
			set local session_replication_role = origin;
			v_got := pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)) || ' | ' || (select count(*) from public.qorpera_threads_mail_routines(pg_temp.clp_company())) || ' | ' || right(pg_temp.mr_wakes(), 1);
			raise exception using errcode = 'PT001';
		exception when sqlstate 'PT001' then null; end;
		perform pg_temp.mr_is('4: ' || v_case.what, v_got, case v_case.what when 'nothing at all' then 'Letter 1: Alice, Answers the post | 1 | 1' when 'a conversation that was thrown away' then 'Letter 1: nobody | 1 | 0' else 'Letter 1: nobody | 0 | 0' end);
	end loop;
	perform pg_temp.mr_is('5: a letter is taken', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_read('failed');
	perform pg_temp.mr_is('5: one whose run broke off has nobody', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)), 'Letter 1: nobody');
	perform pg_temp.mr_is('5: because nobody is woken by it again', pg_temp.mr_wakes(), '0');
end $$;
rollback to savepoint mr_start;

do $$
begin
	perform pg_temp.mr_outside(1, 2);
	update public.qorpera_mail_threads set trashed_at = clock_timestamp() where id = (select letter.thread_id from public.qorpera_mail_received as letter where letter.subject = 'Letter 1');
	perform pg_temp.mr_is('6: of two letters, only the one that was not thrown away', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)), 'Letter 1: nobody; Letter 2: Alice, Answers the post');
	perform pg_temp.mr_wakes();
	perform pg_temp.mr_is('6: and that is what the run gets', pg_temp.mr_read(), 'Letter 2');
end $$;
rollback to savepoint mr_start;

do $$
begin
	update public.qorpera_cloud_routines set max_occurrences = 1 where id = '15520000-0000-4000-8000-0000000000e1';
	perform pg_temp.mr_outside(1, 1);
	perform pg_temp.mr_is('7: a routine has one run left', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.mr_read();
	perform pg_temp.mr_outside(2, 2);
	perform pg_temp.mr_is('7: with its runs used up, the next letter has nobody', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)), 'Letter 1: Alice, Answers the post; Letter 2: nobody');
	perform pg_temp.mr_is('7: and wakes nobody', right(pg_temp.mr_wakes(), 1), '0');
	update public.qorpera_cloud_routines set status = 'active' where id = '15520000-0000-4000-8000-0000000000e1';
	update public.qorpera_event_listener_cursors set active = true where routine_id = '15520000-0000-4000-8000-0000000000e1';
	perform pg_temp.mr_outside(4, 4);
	perform pg_temp.mr_is('7: nor before the routine is marked as ended', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)) || ' | ' || right(pg_temp.mr_wakes(), 1), 'Letter 1: Alice, Answers the post; Letter 2: nobody; Letter 4: nobody | 0');
	update public.qorpera_cloud_routines set max_occurrences = 2 where id = '15520000-0000-4000-8000-0000000000e1';
	perform pg_temp.mr_is('7: one run more, and it has the letter', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)) || ' | ' || right(pg_temp.mr_wakes(), 1), 'Letter 1: Alice, Answers the post; Letter 2: nobody; Letter 4: Alice, Answers the post | 1');
end $$;
rollback to savepoint mr_start;

do $$
begin
	perform pg_temp.mr_outside(1, 1);
	update public.qorpera_cloud_routines set expires_at = clock_timestamp() where id = '15520000-0000-4000-8000-0000000000e1';
	perform pg_sleep(0.01);
	perform pg_temp.mr_outside(2, 2);
	perform pg_temp.mr_is('8: a letter from before the routine''s end is still its own, and one from after it is not', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)), 'Letter 1: Alice, Answers the post; Letter 2: nobody');
	perform pg_temp.mr_is('8: and that is how the step does it', pg_temp.mr_wakes(), 'due, 1');
	perform pg_temp.base_assert(position('and public.qorpera_routine_occurrence_count(new.routine_id) >= v_routine.max_occurrences then' in pg_get_functiondef('public.qorpera_routine_occurrence_lifecycle()'::regprocedure)) > 0
		and position('if v_routine.expires_at is not null and new.scheduled_for >= v_routine.expires_at then' in pg_get_functiondef('public.qorpera_routine_occurrence_lifecycle()'::regprocedure)) > 0, '9: the text that every release reads stands');
end $$;
rollback to savepoint mr_start;

do $$
declare v jsonb;
begin
	perform pg_temp.cis_member((pg_temp.base_owner() ->> 'userId')::uuid, format('select to_jsonb(public.qorpera_create_company_mailbox(%L, %L, ''salg.cykler'', ''Sales''))', pg_temp.clp_company(), pg_temp.cwf_environment()));
	perform pg_temp.mr_outside(1, 1);
	v := public.qorpera_receive_mail('15520000-0000-4000-8000-000000000002', array['salg.cykler@mail.example.test'], jsonb_build_object('schema', 'qorpera.mail/v1', 'emailId', '15520000-0000-4000-8000-000000000002', 'subject', 'Letter 2',
		'from', 'Bo <bo@example.org>', 'to', jsonb_build_array('salg.cykler@mail.example.test'), 'automated', false, 'messageId', '<2@mail.example.test>', 'text', 'A price?', 'authentication', '{"spf":"pass","dkim":"pass","dmarc":"pass"}'::jsonb)::text);
	perform pg_temp.base_assert(v #>> '{results,0,outcome}' = 'accepted', 'it arrives: ' || v::text);
	perform pg_temp.mr_is('3: a mailbox that no routine listens to has nobody', pg_temp.mr_has(public.qorpera_threads_letters(pg_temp.clp_company(), 8)), 'Letter 1: Alice, Answers the post; Letter 2: nobody');
	perform pg_temp.mr_is('3: and wakes nobody', pg_temp.mr_wakes() || ', ' || pg_temp.mr_read(), 'due, 1, Letter 1');
end $$;
