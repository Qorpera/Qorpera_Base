-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create temporary table tl_kept(name text primary key, kept text);
do $$
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People come back a second time.', 'Coming back', null);
	perform pg_temp.tr_two_wait(1, '23');
	perform pg_temp.tr_two_wait(2, '45');
	perform pg_temp.tr_two_wait(3, 'ef');
	insert into pg_temp.tl_kept values ('run 2', pg_temp.tr_starts(2)::text), ('run 3', pg_temp.tr_starts(3)::text);
	insert into pg_temp.tl_kept values ('run', pg_temp.tr_starts()::text), ('shop', (pg_temp.tr_hand_in('shop')).session_id::text), ('portal', (pg_temp.tr_hand_in('portal')).session_id::text);
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.tl(p_name text) returns text language sql as $$ select kept from pg_temp.tl_kept where name = p_name $$;

select set_config('qorpera_test.tl_first_xid', xid(pg_current_xact_id())::text, false);
select dblink_connect('tl_' || name, 'dbname=' || current_database()) from unnest(array['member', 'other', 'run', 'again']) as name;
select set_config('qorpera_test.tl_' || name || '_pid', pid::text, false)
from unnest(array['member', 'other', 'run', 'again']) as name, lateral dblink('tl_' || name, 'select pg_backend_pid()') as backend(pid integer);
create function pg_temp.tl_alone_in_database() returns void language plpgsql as $$
begin
	if exists (select 1 from pg_catalog.pg_stat_activity as activity where activity.datname = current_database() and activity.backend_type = 'client backend' and activity.pid <> pg_backend_pid()
		and activity.pid::text not in (select current_setting('qorpera_test.tl_' || name || '_pid') from unnest(array['member', 'other', 'run', 'again']) as name)) then
		raise exception 'The thread lock test needs the database to itself: another connection is open'; end if;
end $$;
select pg_temp.tl_alone_in_database();
create temporary table tl_counts as select * from dblink('tl_member', $$
	select format('%I.%I', namespace.nspname, class.relname),
		(xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', namespace.nspname, class.relname), false, true, '')))[1]::text::bigint
	from pg_catalog.pg_class class join pg_catalog.pg_namespace namespace on namespace.oid = class.relnamespace
	where class.relkind = 'r' and namespace.nspname not in ('pg_catalog','information_schema') and namespace.nspname !~ '^pg_(temp|toast)'
$$) as counted(table_name text, row_count bigint);
create temporary table tl_rows (table_name text, row_value jsonb);
do $$
declare v_table text; v_expected bigint; v_untouched bigint; v_first xid := current_setting('qorpera_test.tl_first_xid')::xid;
begin
	for v_table, v_expected in select table_name, row_count from pg_temp.tl_counts loop
		execute format('select count(*) from %s where age(xmin) > age(%L::xid)', v_table, v_first) into v_untouched;
		if v_untouched <> v_expected then
			insert into pg_temp.tl_rows select v_table, kept.row_value
			from dblink('tl_member', format('select to_jsonb(kept) from %s kept', v_table)) as kept(row_value jsonb);
		end if;
	end loop;
end $$;
commit;

select dblink_exec('tl_' || name, 'set role authenticated'), dblink_exec('tl_' || name, format('set request.jwt.claims = %L', jsonb_build_object('role', 'authenticated', 'sub', pg_temp.cis_dana())::text))
from unnest(array['member', 'other']) as name;
select dblink_exec('tl_' || name, 'set role service_role'), dblink_exec('tl_' || name, 'set request.jwt.claims = ''{"role":"service_role"}''') from unnest(array['run', 'again']) as name;

create function pg_temp.tl_race(p_first text, p_call text, p_second text, p_then text, p_held text default null) returns jsonb language plpgsql as $$
declare v_waited boolean := false; v_first text; v_second text; v_error text;
begin
	perform dblink_exec('tl_' || p_first, 'begin');
	select answer into v_first from dblink('tl_' || p_first, 'select (' || p_call || ')::text') as call(answer text);
	if p_held is not null then perform dblink_exec('tl_' || p_first, p_held); end if;
	perform dblink_send_query('tl_' || p_second, 'select (' || p_then || ')::text');
	for v_try in 1 .. 100 loop
		v_waited := current_setting('qorpera_test.tl_' || p_first || '_pid')::integer = any (pg_blocking_pids(current_setting('qorpera_test.tl_' || p_second || '_pid')::integer));
		exit when v_waited or dblink_is_busy('tl_' || p_second) = 0;
		perform pg_sleep(0.025);
	end loop;
	perform dblink_exec('tl_' || p_first, 'commit');
	select answer into v_second from dblink_get_result('tl_' || p_second, false) as call(answer text);
	v_error := nullif(dblink_error_message('tl_' || p_second), 'OK');
	perform * from dblink_get_result('tl_' || p_second, false) as call(answer text);
	return jsonb_build_object('first', v_first::jsonb, 'second', v_second::jsonb, 'waited', v_waited, 'error', v_error);
end $$;
create function pg_temp.tl_twice(p_call text, p_args jsonb) returns jsonb language plpgsql as $$
declare v_args text; v_call text;
begin
	select string_agg(format(', %s => %L', arg.key, case when jsonb_typeof(arg.value) = 'string' then arg.value #>> '{}' else arg.value::text end), '') into v_args from jsonb_each(p_args) as arg;
	v_call := format('public.%I(p_binding => %L%s)', p_call, pg_temp.tl('run'), v_args);
	return pg_temp.tl_race('run', v_call, 'again', v_call);
end $$;

do $$
declare v jsonb := pg_temp.tl_twice('qorpera_thread_says', '{"p_lines":[{"key":"1","kind":"said","says":"I begin with the calendar."}]}');
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and (select count(*) = 1 from public.qorpera_thread_entries where says = 'I begin with the calendar.'), '1: said again over a slow first call, it stands there once: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_twice('qorpera_thread_asks', '{"p_key":"a1","p_question":{"text":"May one book on a Sunday?","options":["Yes","No"]}}');
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #> '{first,askId}' is not null and v -> 'second' = v -> 'first', '1: and a question asked again has the first answer: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('member', format('public.qorpera_approve_session_all(%L)', pg_temp.tl('shop')), 'run', format('public.qorpera_thread_hands_in(%L, %L)', pg_temp.tl('run'),
	jsonb_build_object('key', 'r1', 'thing', 'shop', 'headSha', repeat('5', 40), 'title', 'Work 5', 'summary', 'Newer.', 'says', 'The website shows another thing.', 'shownWhen', 'Open it.')));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #>> '{second,refused}' = 'landing_now' and (pg_temp.tr_hand_in('shop')).state = 'landing' and (pg_temp.tr_hand_in('shop')).head_sha = repeat('2', 40),
		'2: a revision that meets a yes is told that it is landing, and nothing is lost: ' || v::text);
end $$;
do $$
begin
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landed', '2: it lands');
end $$;
do $$
declare v jsonb := pg_temp.tl_twice('qorpera_thread_hands_in', jsonb_build_object('p_hand_in', jsonb_build_object('key', 'n1', 'thing', 'shop', 'headSha', repeat('6', 40), 'title', 'Work 6',
	'summary', 'New.', 'says', 'The website shows a third thing.', 'shownWhen', 'Open it.')));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #> '{first,handInId}' is not null and v -> 'second' = v -> 'first' and (select count(*) = 1 from public.qorpera_thread_entries where kind = 'handed_in' and says = 'Work 6'),
		'1: nor is anything handed in twice: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('member', format('public.qorpera_approve_session_all(%L)', pg_temp.tl('portal')), 'other', format('public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #>> '{second,state}' = 'ended' and (pg_temp.tr_hand_in('portal')).state = 'landing' and (pg_temp.tr_hand_in('shop')).state = 'dropped',
		'3: who ends a thread while another says yes waits for the yes, and the two do not block each other: ' || v::text);
end $$;

create function pg_temp.tl_hands(p_number integer, p_thing text, p_head text) returns text language sql as $$
	select format('public.qorpera_thread_hands_in(%L, %L)', pg_temp.tl('run ' || p_number), jsonb_build_object('key', p_thing || p_head, 'thing', p_thing, 'headSha', repeat(p_head, 40), 'title', 'Work ' || p_head, 'summary', 'Newer.',
		'says', format('Thread %s shows something newer (%s).', p_number, p_head), 'shownWhen', 'Open it.'))
$$;
do $$
declare v jsonb := pg_temp.tl_race('run', pg_temp.tl_hands(2, 'shop', '8'), 'again', pg_temp.tl_hands(3, 'shop', '9'));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #> '{first,revises}' = 'true' and v #> '{second,revises}' = 'true' and (pg_temp.tr_hand_in('shop', 2)).head_sha = repeat('8', 40)
		and (pg_temp.tr_hand_in('shop', 3)).head_sha = repeat('9', 40), '4: two threads that revise at the same moment both do: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('run', pg_temp.tl_hands(2, 'portal', 'b'), 'again', format('public.qorpera_thread_hand_in_checked(%L, %L, %L, %L)', (pg_temp.tr_thread(3)).worker_id, pg_temp.tr_token(3), (pg_temp.tr_hand_in('shop', 3)).id,
	jsonb_build_object('outcome', 'staged', 'parentSha', repeat('1', 40), 'headSha', repeat('9', 40), 'affectedPaths', '["nine.html"]'::jsonb, 'diffStats', '{"filesChanged":1,"additions":9,"deletions":2}'::jsonb)));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #>> '{second,state}' = 'trying' and (pg_temp.tr_hand_in('portal', 2)).state = 'asked', '4: one revises while the other''s work is checked: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('run', pg_temp.tl_hands(2, 'portal', 'c'), 'member', format('public.qorpera_discard_surface_session(%L, ''Not like that.'')', (pg_temp.tr_hand_in('portal', 3)).session_id));
begin
	perform pg_temp.base_assert(v -> 'error' = 'null' and (pg_temp.tr_hand_in('portal', 3)).state = 'dropped' and (pg_temp.tr_hand_in('portal', 2)).head_sha = repeat('c', 40), '4: one revises while somebody says no to the other: ' || v::text);
end $$;
select dblink_exec('tl_other', 'reset role');
do $$
declare v jsonb; v_envelope constant uuid := (pg_temp.tr_hand_in('shop', 3)).session_id;
begin
	v := pg_temp.tl_race('other', format('select to_json(public.qorpera_thread_build_fails(own, ''publish'', ''Work 9'', ''No room.'')::text || public.qorpera_thread_build_fails(own, ''preview'', ''Work 9'', ''No room.'')::text)
		from public.qorpera_surface_sessions as own where own.id = %L', v_envelope), 'run', pg_temp.tl_hands(2, 'portal', 'a'));
	perform pg_temp.base_assert(v -> 'waited' = 'false' and v -> 'error' = 'null' and (pg_temp.tr_hand_in('shop', 3)).state = 'sent_back' and (pg_temp.tr_hand_in('portal', 2)).head_sha = repeat('a', 40),
		'4: a build of the other that fails holds no thread until its commit: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('member', format('public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread(2)).id), 'again', pg_temp.tl_hands(3, 'shop', 'd'));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #>> '{first,state}' = 'ended' and v #> '{second,revises}' = 'true' and (pg_temp.tr_hand_in('shop', 2)).state = 'dropped' and (pg_temp.tr_hand_in('shop', 3)).head_sha = repeat('d', 40),
		'4: one ends while the other revises: ' || v::text);
end $$;
insert into auth.users(id, email, raw_user_meta_data) values ('15190000-0000-4000-8000-000000000001', 'olga9@example.test', '{"name":"Olga"}');
select dblink_exec('tl_' || name, 'set role authenticated'), dblink_exec('tl_' || name, 'set request.jwt.claims = ''{"role":"authenticated","sub":"15190000-0000-4000-8000-000000000001"}''') from unnest(array['other', 'again']) as name;
create function pg_temp.tl_olga() returns void language sql as $$
	insert into public.qorpera_profile_members(profile_id, user_id, email, role) values (pg_temp.clp_company(), '15190000-0000-4000-8000-000000000001', 'olga9@example.test', 'admin')
$$;
create function pg_temp.tl_leaves() returns text language sql as $$ select format('public.qorpera_leave_hosted_profile(%L)', pg_temp.clp_company()) $$;
create function pg_temp.tl_word(p_says text) returns text language sql as $$ select format('public.qorpera_say_to_threads(%L, %L, %L)', pg_temp.clp_company(), extensions.gen_random_uuid(), p_says) $$;
create function pg_temp.tl_fell(p_says text) returns boolean language sql as $$
	select count(*) = 1 and bool_and(word.taken_back_at is not null and word.taken_back_by is null and exists (select 1 from public.qorpera_thread_entries as line where line.standing_word_id = word.id and line.from_kind = 'platform'))
	from public.qorpera_thread_standing_words as word where word.says = p_says
$$;
select pg_temp.tl_olga();
do $$
declare v jsonb := pg_temp.tl_race('again', pg_temp.tl_leaves(), 'other', pg_temp.tl_word('Said while leaving.'));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'false' and v -> 'error' = 'null' and v #> '{second,wordId}' is not null and pg_temp.tl_fell('Said while leaving.'), '5: a word said before a removal is over falls with it: ' || v::text);
end $$;
select pg_temp.tl_olga();
do $$
declare v jsonb := pg_temp.tl_race('other', pg_temp.tl_word('Said just before.'), 'again', pg_temp.tl_leaves());
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v -> 'second' = 'true' and pg_temp.tl_fell('Said just before.'), '5: a removal waits for a word that is being said, and takes it along: ' || v::text);
end $$;
select pg_temp.tl_olga();
do $$
declare v jsonb := pg_temp.tl_race('again', pg_temp.tl_leaves(), 'other', pg_temp.tl_word('Said too late.'), 'set constraints all immediate');
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v ->> 'error' like '%speak to all of them%' and not exists (select 1 from public.qorpera_thread_standing_words where says = 'Said too late.'), '5: a word that waits for a removal is not said any more: ' || v::text);
end $$;
select pg_temp.tl_olga();
insert into public.qorpera_agreements(profile_id, number, thread_id, what, day, at_time, zone, outside_name, said) select pg_temp.clp_company(), number, (pg_temp.tr_thread(3)).id, 'Visit ' || number, current_date + 5, '10:00', 'UTC', 'Kim', '[{"by":"Kim","says":"Yes."}]'
from generate_series(1, 2) as number;
create function pg_temp.tl_seen(p_number integer) returns text language sql as $$
	select format('public.qorpera_answer_agreement(%L, 1, ''seen'')', known.id) from public.qorpera_agreements as known where known.profile_id = pg_temp.clp_company() and known.number = p_number
$$;
do $$
declare v jsonb := pg_temp.tl_race('member', pg_temp.tl_seen(1), 'other', pg_temp.tl_seen(1));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #>> '{first,state}' = 'taken' and v ->> 'error' like '%has taken it already%' and (select taken_by = pg_temp.cis_dana() from public.qorpera_agreements where number = 1), '6: of two who take it at the same moment the first has it: ' || v::text);
end $$;
do $$
declare v jsonb := pg_temp.tl_race('run', format('public.qorpera_thread_agrees(%L, %L)', pg_temp.tl('run 3'), jsonb_build_object('key', 'move', 'agreement', 2, 'what', 'Visit 2', 'day', to_char(current_date + 6, 'YYYY-MM-DD'), 'time', '10:00',
	'with', '{"name":"Kim"}'::jsonb, 'said', '[{"by":"Kim","says":"A day later, please."}]'::jsonb)), 'member', pg_temp.tl_seen(2));
begin
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #> '{first,version}' = '2' and v ->> 'error' like '%has changed since it was shown%' and (select taken_by is null from public.qorpera_agreements where number = 2), '6: nobody takes the time it had while the agent moves it: ' || v::text);
end $$;
create temporary table tl_mails_were as select pg_get_functiondef('public.qorpera_agreement_mails_on()'::regprocedure) as were;
create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '' as 'select true';
insert into pg_temp.tl_rows select 'public.qorpera_mail_settings', to_jsonb(kept) from public.qorpera_mail_settings as kept where not exists (select 1 from pg_temp.tl_rows where table_name = 'public.qorpera_mail_settings');
do $$
declare v_hook uuid := extensions.gen_random_uuid(); v_box uuid := extensions.gen_random_uuid(); v_environment constant uuid := (select environment_id from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company()); v_at constant timestamptz := clock_timestamp();
begin
	update public.qorpera_fill_places_companies set letters_from = v_at where profile_id = pg_temp.clp_company();
	perform set_config('session_replication_role', 'replica', true);
	update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
	insert into public.qorpera_event_hooks select (jsonb_populate_record(null::public.qorpera_event_hooks, jsonb_build_object('id', v_hook, 'profile_id', pg_temp.clp_company(), 'environment_id', v_environment,
		'name', 'hello', 'purpose', 'mail', 'proof', 'mail', 'address', repeat('h', 43), 'status', 'active', 'max_body_bytes', 262144, 'per_minute', 60, 'created_by_user_id', pg_temp.cis_dana(), 'created_at', v_at, 'updated_at', v_at))).*;
	insert into public.qorpera_company_mailboxes(id, hook_id, profile_id, environment_id, local_part, created_by_user_id) values (v_box, v_hook, pg_temp.clp_company(), v_environment, 'hello', pg_temp.cis_dana());
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43), 'profile_id', pg_temp.clp_company(),
		'environment_id', v_environment, 'mailbox_id', v_box, 'received_at', v_at, 'from_address', 'known@example.com', 'subject', 'A question', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb,
		'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, thread)
	values (extensions.gen_random_uuid(), pg_temp.clp_company(), v_environment, v_box, extensions.gen_random_uuid(), 'call long ago', pg_temp.cis_agent(), 'Co-Founder at Bikes', array['known@example.com'], 'Long ago', 'Hello.', 'sent', v_at - interval '200 days', repeat('o', 43));
end $$;
create function pg_temp.tl_letter(p_to text) returns jsonb language sql as $$ select jsonb_build_object('from', 'hello', 'to', jsonb_build_array(p_to), 'subject', 'A time', 'text', 'Hello.') $$;
select dblink_exec('tl_other', format('set request.jwt.claims = %L', jsonb_build_object('role', 'authenticated', 'sub', pg_temp.cis_dana())::text));
create function pg_temp.tl_asked(p_call text, p_to text) returns uuid language plpgsql as $$
declare v jsonb;
begin
	select answer::jsonb into v from dblink('tl_run', format('select public.qorpera_record_action_review(%L, %L)::text', pg_temp.tl('run 3'), jsonb_build_object('callId', p_call, 'tool', 'send_mail', 'effect', 'external', 'argumentSha256', encode(extensions.digest(p_call, 'sha256'), 'hex'),
		'action', jsonb_build_object('title', 'Send an email', 'arguments', pg_temp.tl_letter(p_to)::text), 'decision', 'allow', 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'It is asked for.', 'proposedRule', null, 'reviewerModel', 'm'))) as call(answer text);
	perform pg_temp.base_assert(v ->> 'card' = 'true', 'it waits on a card: ' || v::text);
	return (v ->> 'reviewId')::uuid;
end $$;
do $$
declare v_review uuid := pg_temp.tl_asked('m1', 'one@example.com'); v jsonb;
begin
	v := pg_temp.tl_race('member', format('public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)', v_review, extensions.gen_random_uuid()), 'other', format('public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)', v_review, extensions.gen_random_uuid()));
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v #>> '{first,answer}' = 'allow_once' and v ->> 'error' like '%already answered%' and (select count(*) = 1 from public.qorpera_company_mail_outbox where 'one@example.com' = any (recipients_to)),
		'7: two press yes at the same moment, and one letter goes: ' || v::text);
end $$;
do $$
declare v_yes uuid := pg_temp.tl_asked('m2', 'two@example.com'); v_changed uuid := pg_temp.tl_asked('m3', 'three@example.com'); v jsonb;
begin
	v := pg_temp.tl_race('member', format('public.qorpera_answer_action_review(%L, %L, ''allow_once'', null, null, null)', v_yes, extensions.gen_random_uuid()), 'other', format('public.qorpera_send_letter_corrected(%L, %L, ''A time'', ''We come on Thursday.'')', v_changed, extensions.gen_random_uuid()));
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #>> '{second,mailId}' is not null and (select count(*) = 2 from public.qorpera_company_mail_outbox where recipients_to && array['two@example.com', 'three@example.com']),
		'7: a yes and a correction at the same moment wait for each other and do not block: ' || v::text);
end $$;
select dblink_exec('tl_' || name, 'reset role'), dblink_exec('tl_' || name, 'set role service_role'), dblink_exec('tl_' || name, 'set request.jwt.claims = ''{"role":"service_role"}''') from unnest(array['run', 'again']) as name;
do $$
declare v jsonb; v_call constant text := 'public.qorpera_send_agent_mail(%L, %L, %L)';
begin
	v := pg_temp.tl_race('run', format(v_call, pg_temp.tl('run 2'), 'k1', pg_temp.tl_letter('known@example.com')), 'again', format(v_call, pg_temp.tl('run 3'), 'k2', pg_temp.tl_letter('known@example.com')));
	perform pg_temp.base_assert(v -> 'waited' = 'true' and v -> 'error' = 'null' and v #>> '{first,schema}' = 'qorpera.agent-mail/v1' and v #>> '{second,schema}' = 'qorpera.agent-mail-held/v1' and (select count(*) = 1 from public.qorpera_company_mail_outbox where 'known@example.com' = any (recipients_to) and subject <> 'Long ago'),
		'8: of two threads that write to the same person at the same moment the second is told: ' || v::text);
end $$;
create function pg_temp.tl_waiting(p_thread_letter text) returns void language plpgsql as $$
begin
	perform set_config('session_replication_role', 'replica', true);
	update public.qorpera_company_mail_outbox set status = p_thread_letter, attempt_count = 0, next_attempt_at = clock_timestamp() + interval '1 hour' where profile_id = pg_temp.clp_company() and 'known@example.com' = any (recipients_to) and subject <> 'Long ago';
	perform set_config('session_replication_role', 'origin', true);
end $$;
do $$
begin
	update public.qorpera_fill_places_companies set letters_from = null where profile_id = pg_temp.clp_company();
	perform set_config('session_replication_role', 'replica', true);
	update public.qorpera_company_mail_outbox set status = 'sent' where profile_id = pg_temp.clp_company() and status <> 'sent';
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, next_attempt_at, thread)
	select extensions.gen_random_uuid(), mail.profile_id, mail.environment_id, mail.mailbox_id, extensions.gen_random_uuid(), 'call ordinary', mail.staff_agent_id, mail.from_name, array['ordinary@example.com'], 'Of another agent', 'Hello.', 'retrying', clock_timestamp(), clock_timestamp() + interval '1 hour', repeat('p', 43)
	from public.qorpera_company_mail_outbox as mail where mail.subject = 'Long ago' and mail.profile_id = pg_temp.clp_company();
end $$;
select dblink_exec('tl_run', 'reset role');
do $$
declare v jsonb; v_changed uuid := pg_temp.tl_asked('s1', 'four@example.com');
begin
	v := pg_temp.tl_race('run', 'to_jsonb(public.qorpera_thread_letters_taken_back())', 'other', format('public.qorpera_send_letter_corrected(%L, %L, ''A time'', ''We come on Friday.'')', v_changed, extensions.gen_random_uuid()));
	perform pg_temp.base_assert(v -> 'waited' = 'false' and v -> 'error' = 'null' and v -> 'first' = '0' and v #>> '{second,mailId}' is not null, '9: where no letter of a thread waits, a send does not wait for the minute''s look: ' || v::text);
	perform pg_temp.tl_waiting('pending');
end $$;
do $$
declare v jsonb; v_changed uuid := pg_temp.tl_asked('s2', 'five@example.com');
begin
	v := pg_temp.tl_race('other', format('public.qorpera_send_letter_corrected(%L, %L, ''A time'', ''We come on Saturday.'')', v_changed, extensions.gen_random_uuid()), 'run', 'to_jsonb(public.qorpera_thread_letters_taken_back())');
	perform pg_temp.base_assert(v -> 'waited' = 'false' and v -> 'error' = 'null' and v -> 'second' = '0', '9: and the look waits for no send, but leaves the company to the next one: ' || v::text);
end $$;
select dblink_exec('tl_run', 'set role service_role');
do $$
begin
	perform pg_temp.base_assert(public.qorpera_thread_letters_taken_back() = 1 and public.qorpera_thread_letters_taken_back() = 0, '9: which takes the letter back, once');
	perform pg_temp.base_assert((select mail.status = 'retrying' from public.qorpera_company_mail_outbox as mail where mail.subject = 'Of another agent'), '9: and not what another agent sends');
end $$;
do $$
begin
	execute (select were from pg_temp.tl_mails_were);
end $$;
do $$
declare v_table text; v_columns text; v_expected bigint; v_count bigint; v_wrong text[] := '{}'; v_first xid := current_setting('qorpera_test.tl_first_xid')::xid;
begin
	perform pg_temp.tl_alone_in_database();
	perform dblink_disconnect(name) from unnest(array['tl_member','tl_other','tl_run','tl_again']) name;
	perform set_config('session_replication_role', 'replica', true);
	for v_table in select format('%I.%I', namespace.nspname, class.relname)
		from pg_catalog.pg_class class join pg_catalog.pg_namespace namespace on namespace.oid = class.relnamespace
		where class.relkind = 'r' and namespace.nspname not in ('pg_catalog','information_schema') and namespace.nspname !~ '^pg_(temp|toast)' loop
		execute format('delete from %s where age(xmin) <= age(%L::xid)', v_table, v_first);
	end loop;
	for v_table in select distinct table_name from pg_temp.tl_rows loop
		select string_agg(quote_ident(attribute.attname), ',' order by attribute.attnum) into v_columns
		from pg_catalog.pg_attribute attribute where attribute.attrelid = v_table::regclass and attribute.attnum > 0
			and not attribute.attisdropped and attribute.attgenerated = '';
		execute format('insert into %1$s (%2$s) overriding system value select %2$s from (select (jsonb_populate_record(null::%1$s, kept.row_value)).*
			from pg_temp.tl_rows kept where kept.table_name = %3$L
				and not exists (select 1 from %1$s present where to_jsonb(present) = kept.row_value)) restored', v_table, v_columns, v_table);
		execute format('select count(*) from pg_temp.tl_rows kept where kept.table_name = %2$L
			and not exists (select 1 from %1$s present where to_jsonb(present) = kept.row_value)', v_table, v_table) into v_count;
		if v_count > 0 then v_wrong := v_wrong || format('%s: %s rows not restored as they were', v_table, v_count); end if;
	end loop;
	for v_table, v_expected in select table_name, row_count from pg_temp.tl_counts loop
		execute format('select count(*) from %s', v_table) into v_count;
		if v_count <> v_expected then
			v_wrong := v_wrong || format('%s %s/%s', v_table, v_count, v_expected); end if;
	end loop;
	if cardinality(v_wrong) > 0 then raise exception 'Thread lock test cleanup left other row counts: %', v_wrong; end if;
end $$;
