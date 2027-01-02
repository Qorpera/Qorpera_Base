-- @fixture 1539_agreements.test.sql until "savepoint ag_ready;"
create function pg_temp.mw_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.mw_hour(p_user uuid, p_hour integer) returns void language plpgsql as $$
declare v_ahead integer := (p_hour - extract(hour from clock_timestamp() at time zone 'UTC')::integer + 36) % 24 - 12;
begin
	perform pg_temp.cis_member(p_user, format('select to_jsonb(public.qorpera_tell_app_time_zone(%L)::text)', case when v_ahead = 0 then 'Etc/UTC' else format('Etc/GMT%s%s', case when v_ahead > 0 then '-' else '+' end, abs(v_ahead)) end));
end $$;
create function pg_temp.mw_on(p_since interval default '1 day') returns void language sql as $$ update public.qorpera_login_mail_settings set waiting_from = clock_timestamp() - p_since $$;
create function pg_temp.mw_later(p_by interval) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_thread_entries set at = at - p_by;
	update public.qorpera_thread_hand_ins set told_at = told_at - p_by, asked_at = asked_at - p_by, held = (select jsonb_agg(jsonb_set(part.value, '{at}', to_jsonb(((part.value ->> 'at')::timestamptz - p_by)::text))) from jsonb_array_elements(held) as part(value)) where jsonb_typeof(held) = 'array' and held <> '[]';
	update public.qorpera_surface_sessions set updated_at = updated_at - p_by;
	set local session_replication_role = origin;
	update public.qorpera_waiting_mail_people set looked_at = looked_at - p_by;
end $$;
create function pg_temp.mw_asks(p_binding jsonb, p_key text, p_says text) returns uuid language sql as $$
	select (pg_temp.tr_calls(p_binding, 'qorpera_thread_asks', jsonb_build_object('p_key', p_key, 'p_question', jsonb_build_object('text', p_says))) ->> 'askId')::uuid
$$;
create function pg_temp.mw_answers(p_ask uuid) returns void language sql as $$
	select pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, %L, %L)', (pg_temp.tr_thread()).id, extensions.gen_random_uuid(), 'Yes.', p_ask))::text::void
$$;
create function pg_temp.mw_due() returns text language sql as $$
	select coalesce(string_agg(public.qorpera_threads_member_name(pg_temp.clp_company(), person.user_id), ', ' order by public.qorpera_threads_member_name(pg_temp.clp_company(), person.user_id)), 'nobody') from public.qorpera_waiting_mail_people as person where person.due_since is not null
$$;
create function pg_temp.mw_look() returns text language plpgsql as $$
declare v boolean := public.qorpera_waiting_mails_look(clock_timestamp());
begin
	perform pg_temp.base_assert(v = (pg_temp.mw_due() <> 'nobody'), 'the look says whether somebody is due');
	return pg_temp.mw_due();
end $$;
create function pg_temp.mw_claims() returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_claim_waiting_mails(10, %L)', extensions.gen_random_uuid()))
$$;
create function pg_temp.mw_to(p_jobs jsonb) returns text language sql as $$
	select coalesce(string_agg(format('%s %s/%s', split_part(job.value ->> 'recipient_email', '@', 1), job.value ->> 'still', job.value ->> 'count'), ', ' order by job.value ->> 'recipient_email'), 'nobody') from jsonb_array_elements(p_jobs) as job(value)
$$;
create function pg_temp.mw_says(p_jobs jsonb, p_who text) returns text language sql as $$
	select string_agg(concat_ws(', ', thing.value ->> 'kind', thing.value ->> 'name', thing.value ->> 'named_by', thing.value ->> 'says', thing.value ->> 'stands'), '; ' order by thing.place) from jsonb_array_elements(p_jobs) as job(value), jsonb_array_elements(job.value -> 'things') with ordinality as thing(value, place) where job.value ->> 'recipient_email' like p_who || '%'
$$;
create function pg_temp.mw_ends(p_job jsonb, p_error text default null, p_again boolean default false) returns text language sql as $$
	select pg_temp.cis_service(format('select to_jsonb(public.qorpera_finish_waiting_mail(%L, %L, %L, %L, %L))', p_job ->> 'mail_id', p_job ->> 'lease_id', case when p_error is null then 'sent-1' end, p_error, p_again)) #>> '{}'
$$;
create function pg_temp.mw_dana() returns text language sql as $$ select split_part(account.email, '@', 1) from auth.users as account where account.id = pg_temp.cis_dana() $$;
select pg_temp.mw_hour(known.id, 12) from (values (pg_temp.cis_dana()), (pg_temp.ag_ida()), (pg_temp.ag_rita()), (pg_temp.ag_olga())) as known(id);
insert into public.qorpera_member_app_languages(user_id, language) values (pg_temp.cis_dana(), 'da') on conflict (user_id) do update set language = 'da';
savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_ask uuid; v jsonb; v_job jsonb;
begin
	v_ask := pg_temp.mw_asks(v_binding, 'a', 'Which hours are right?');
	perform pg_temp.mw_later('2 hours');
	perform pg_temp.mw_is('1: nothing goes out until an operator says so', pg_temp.mw_look() || ', ' || pg_temp.mw_to(pg_temp.mw_claims()) || ', ' || public.qorpera_login_mail_tick()::text, 'nobody, nobody, false');
	perform pg_temp.mw_on('1 hour');
	perform pg_temp.mw_is('1: what began to wait before that causes no mail', pg_temp.mw_look(), 'nobody');
	perform pg_temp.mw_on();
	perform pg_temp.mw_is('1: nobody is looked at twice in ten minutes', pg_temp.mw_look(), 'nobody');
	update public.qorpera_waiting_mail_people set looked_at = looked_at - interval '10 minutes';
	perform pg_temp.mw_is('1: a question goes to the one who can answer it', pg_temp.mw_look(), 'Dana');
	perform pg_temp.mw_is('1: and the look leaves the platform as it was', auth.role() || ' ' || coalesce(auth.uid()::text, 'nobody'), 'service_role nobody');
	perform pg_temp.base_assert(public.qorpera_login_mail_tick(), '1: it is handed over, with the login mails off');
	v := pg_temp.mw_claims();
	v_job := v -> 0;
	perform pg_temp.mw_is('2: one mail, with what it asks, in its own words', pg_temp.mw_to(v) || ': ' || pg_temp.mw_says(v, pg_temp.mw_dana()), pg_temp.mw_dana() || ' 0/1: question, Booking, member, Which hours are right?, goes_on');
	perform pg_temp.base_assert(v_job @> jsonb_build_object('language', 'da', 'things', jsonb_build_array(jsonb_build_object('link', format('thread/%s/%s', (pg_temp.tr_thread()).id, v_ask), 'profile_id', pg_temp.clp_company(), 'number', 1)))
		and v_job ? 'time_zone' and v_job #> '{things,0}' ? 'company' and not v_job #> '{things,0}' ? 'key' and (v_job #>> '{things,0,since}')::timestamptz < clock_timestamp() - interval '119 minutes', '2: with its link, since when, and the clock of the one who reads it: ' || v_job::text);
	perform pg_temp.mw_is('2: while it is being sent no other takes it', pg_temp.mw_to(pg_temp.mw_claims()), 'nobody');
	perform pg_temp.mw_is('3: one that did not go', pg_temp.mw_ends(v_job, 'busy', true) || ', ' || pg_temp.mw_to(pg_temp.mw_claims()), 'again, nobody');
	perform pg_temp.tr_over(v_binding);
	update public.qorpera_waiting_mails set next_try_at = clock_timestamp();
	v := pg_temp.mw_claims();
	perform pg_temp.mw_is('3: goes as the same mail, as things stand then', pg_temp.mw_says(v, pg_temp.mw_dana()), 'question, Booking, member, Which hours are right?, still');
	perform pg_temp.base_assert(v #> '{0,mail_id}' = v_job -> 'mail_id' and v #>> '{0,still}' = '1' and pg_temp.cis_error(format('select to_jsonb(pg_temp.mw_ends(%L))', v_job)) like '55000%' and pg_temp.mw_ends(v -> 0) = 'sent', '3: held by one sender: ' || v::text);

	perform pg_temp.mw_later('1 hour');
	perform pg_temp.mw_is('4: no second mail that day', pg_temp.mw_look(), 'nobody');
	update public.qorpera_waiting_mails set day = day - 1;
	perform pg_temp.mw_later('1 hour');
	perform pg_temp.mw_is('4: nor the day after for the same thing', pg_temp.mw_look(), 'nobody');
end $$;
rollback to savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_ask uuid; v jsonb; v_hour record;
begin
	perform pg_temp.mw_on();
	v_ask := pg_temp.mw_asks(v_binding, 'a', 'Which hours are right?');
	perform pg_temp.mw_is('5: not before an hour', (public.qorpera_waiting_mail_things(pg_temp.cis_dana(), clock_timestamp() + interval '59 minutes') is null)::text || ', ' || (public.qorpera_waiting_mail_things(pg_temp.cis_dana(), clock_timestamp() + interval '61 minutes') is null)::text, 'true, false');
	perform pg_temp.mw_later('2 hours');
	for v_hour in select * from (values (6, false), (7, true), (21, true), (22, false), (2, false)) as listed(hour, goes) loop
		perform pg_temp.mw_hour(pg_temp.cis_dana(), v_hour.hour);
		perform pg_temp.mw_is('5: at ' || v_hour.hour || ' by her own clock', (public.qorpera_waiting_mail_things(pg_temp.cis_dana(), clock_timestamp()) is not null)::text, v_hour.goes::text);
	end loop;
	perform pg_temp.mw_hour(pg_temp.cis_dana(), 12);
	perform pg_temp.mw_is('6: she is due', pg_temp.mw_look(), 'Dana');
	perform pg_temp.mw_answers(v_ask);
	perform pg_temp.mw_is('6: and answers before it goes', pg_temp.mw_to(pg_temp.mw_claims()) || ', ' || (select count(*) from public.qorpera_waiting_mails), 'nobody, 0');

	v_ask := pg_temp.mw_asks(v_binding, 'b', 'And on Sundays?');
	perform pg_temp.mw_later('2 hours');
	perform pg_temp.mw_is('7: she has switched it off', pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_set_mail_choice(''waiting'', false)')::text || ' ' || pg_temp.mw_look(), '{"sends": true, "schema": "qorpera.mail-choices/v1", "waiting": false} nobody');
	perform pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_set_mail_choice(''waiting'', true)');
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('7: and on again', (pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_read_mail_choices()') ->> 'waiting') || ' ' || pg_temp.mw_look(), 'true Dana');
	update public.qorpera_login_mail_settings set waiting_from = null;
	perform pg_temp.mw_is('7: the answer says when nobody is sent any', pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_read_mail_choices()') ->> 'sends', 'false');
	perform pg_temp.mw_on();
	perform pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_set_mail_choice(''waiting'', false)');
	perform pg_temp.mw_is('7: off also after the look', pg_temp.mw_to(pg_temp.mw_claims()), 'nobody');
	perform pg_temp.cis_member(pg_temp.cis_dana(), 'select public.qorpera_set_mail_choice(''waiting'', true)');
	update auth.users set email_confirmed_at = null where id = pg_temp.cis_dana();
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('7: an address that nobody has confirmed gets none', pg_temp.mw_look(), 'nobody');
	update auth.users set email_confirmed_at = clock_timestamp() where id = pg_temp.cis_dana();
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_look();
	v := pg_temp.mw_claims();
	perform pg_temp.mw_is('8: one that is refused for good', pg_temp.mw_ends(v -> 0, 'no such address'), 'failed');
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('8: is not tried again that day', pg_temp.mw_look(), 'nobody');
	update public.qorpera_waiting_mails set day = day - 1;
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('8: but the next, because she was not told', pg_temp.mw_look(), 'Dana');
end $$;
rollback to savepoint mw_ready;

do $$
declare v_surface uuid; v jsonb; v_shop public.qorpera_thread_hand_ins%rowtype;
begin
	perform pg_temp.mw_on();
	perform pg_temp.tr_two_wait();
	perform pg_temp.mw_later('2 hours');
	perform pg_temp.mw_is('9: finished work goes to everybody who may say yes to it', pg_temp.mw_look(), 'Dana, Ida, Olga');
	perform pg_temp.mw_is('9: and to no viewer', public.qorpera_waiting_for(pg_temp.ag_rita(), clock_timestamp())::text, '[]');
	v := pg_temp.mw_claims();
	v_shop := pg_temp.tr_hand_in('shop');
	perform pg_temp.mw_is('9: each in one mail', pg_temp.mw_says(v, 'ida39'), 'changes, Booking, member, Work 2, goes_on; changes, Booking, member, Work 3, goes_on');
	perform pg_temp.base_assert(v::text like '%' || format('thread/%s/%s', v_shop.thread_id, v_shop.id) || '%', '9: with a link for each to its card: ' || v::text);
	perform pg_temp.mw_ends(job.value) from jsonb_array_elements(v) as job(value);

	update public.qorpera_waiting_mails set day = day - 1;
	select surface.id into v_surface from public.qorpera_surfaces as surface where surface.profile_id = pg_temp.clp_company() and surface.slug = 'shop';
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(null::public.qorpera_surface_sessions, jsonb_build_object('id', '15570000-0000-4000-8000-000000000001', 'profile_id', pg_temp.clp_company(), 'surface_id', v_surface, 'title', 'Opening hours', 'prompt', 'Do it.', 'origin_kind', 'cofounder',
		'state', 'needs_input', 'question', jsonb_build_object('text', 'Are you open at Easter?'), 'has_active_chat', false, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp() - interval '2 hours', 'note_paths', '[]'::jsonb, 'retry_count', 0, 'waiting_on_usage_grace', false, 'is_internal', false,
		'preview_base_change_ids', '[]'::jsonb, 'progress_steps', '[]'::jsonb, 'closed_for_repository_switch', false, 'notify_on_ready', false, 'review_policy', 'none', 'pending_steer', false, 'verification_passed', false, 'claimed_paths', '[]'::jsonb, 'applies_directly', false, 'turn_member_initiated', false))).*;
	set local session_replication_role = origin;
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('10: the day after something new waits', pg_temp.mw_look(), 'Dana, Ida, Olga');
	v := pg_temp.mw_claims();
	perform pg_temp.mw_is('10: an ordinary session as well, first what stands still, and what waited before beside it', pg_temp.mw_says(v, 'ida39'), 'question, Opening hours, Are you open at Easter?, still; changes, Booking, member, Work 2, goes_on; changes, Booking, member, Work 3, goes_on');
	perform pg_temp.base_assert(v::text like '%session/15570000-0000-4000-8000-000000000001%', '10: with its link: ' || v::text);
end $$;
rollback to savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.mw_on();
	perform pg_temp.ag_makes(v_binding, 'a');
	perform pg_temp.mw_is('11: an agreement has its own mail', (public.qorpera_waiting_for(pg_temp.ag_olga(), clock_timestamp() + interval '2 hours'))::text, '[]');
	perform pg_temp.mw_is('12: letters nobody has answered', (select concat_ws(', ', thing.name, coalesce(thing.named_by, 'a stranger'), thing.says, thing.number, thing.stands, thing.link) from public.qorpera_waiting_in_needs(pg_temp.clp_company(), jsonb_build_array(jsonb_build_object('kind', 'letter_unanswered', 'title', 'Anna', 'what', 'Prices',
		'count', 2, 'sessionId', null, 'mailThread', repeat('x', 43), 'since', clock_timestamp()))) as thing), 'Anna, a stranger, Prices, 2, s/inbox/' || repeat('x', 43));
	perform pg_temp.mw_is('12: an agent''s name is the company''s, a title nobody''s, and a kind without words is left out', (select string_agg(concat_ws(' ', thing.kind, coalesce(thing.named_by, 'nobody')), ', ' order by thing.kind) from public.qorpera_waiting_in_needs(pg_temp.clp_company(), jsonb_build_array(
		jsonb_build_object('kind', 'approval', 'title', null, 'what', 'Pay', 'count', 1, 'staffAgentId', pg_temp.cwf_alice(), 'conversationId', extensions.gen_random_uuid(), 'since', clock_timestamp()),
		jsonb_build_object('kind', 'question', 'title', 'Opening hours', 'what', 'When?', 'count', 1, 'surfaceSlug', 'shop', 'sessionId', extensions.gen_random_uuid(), 'since', clock_timestamp()),
		jsonb_build_object('kind', 'something_new', 'title', 'X', 'count', 1, 'since', clock_timestamp()))) as thing), 'approval company, question nobody');
	perform pg_temp.mw_is('13: a stranger to all this', pg_temp.cis_error('select public.qorpera_read_mail_choices()') || ' ' || pg_temp.cis_member_error(pg_temp.cis_dana(), 'select public.qorpera_set_mail_choice(''login'', true)') || ' ' || pg_temp.cis_member_error(pg_temp.cis_dana(), 'select to_jsonb(public.qorpera_tell_app_time_zone(''Mars/Base'')::text)'),
		'42501 Sign in to choose your mails 22023 There is no such mail to choose 22023 Time zone is unknown');
end $$;
rollback to savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_what record;
begin
	perform pg_temp.mw_on();
	perform pg_temp.mw_asks(v_binding, 'a', 'Which hours are right?');
	perform pg_temp.mw_later('2 hours');
	perform pg_temp.mw_look();
	v := pg_temp.mw_claims();
	perform pg_temp.mw_ends(v -> 0, 'busy', true);
	for v_what in select * from (values ('she switches it off', 'update public.qorpera_waiting_mail_people set wants = false'), ('an operator does', 'update public.qorpera_login_mail_settings set waiting_from = null'), ('nothing', 'select 1')) as listed(what, change) loop
		begin
			execute v_what.change;
			update public.qorpera_waiting_mails set next_try_at = clock_timestamp();
			v := jsonb_build_object('goes', pg_temp.mw_to(pg_temp.mw_claims()) <> 'nobody');
			v := v || jsonb_build_object('over', (select mail.over from public.qorpera_waiting_mails as mail));
			raise exception using errcode = 'PT001';
		exception when sqlstate 'PT001' then null; end;
		perform pg_temp.mw_is('14: one that is to be tried again, and ' || v_what.what, v::text, case v_what.what when 'nothing' then '{"goes": true, "over": false}' else '{"goes": false, "over": true}' end);
	end loop;
end $$;
rollback to savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.mw_on();
	perform pg_temp.mw_asks(v_binding, 'a', 'Which hours are right?');
	perform pg_temp.mw_later('2 hours');
	perform pg_temp.mw_look();
	v := pg_temp.mw_claims();
	perform pg_temp.mw_is('15: a sender that had nothing to say', pg_temp.mw_ends(v -> 0, 'NOTHING_TO_SAY'), 'nothing');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_waiting_mails), '15: and that was no mail');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select to_jsonb(pg_temp.mw_ends(%L, ''NOTHING_TO_SAY''))', v -> 0)) like '55000%', '15: once');
	perform pg_temp.mw_later('10 minutes');
	perform pg_temp.mw_is('15: has not used up the day', pg_temp.mw_look(), 'Dana');
end $$;
rollback to savepoint mw_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	perform pg_temp.mw_asks(v_binding, 'a', 'Which hours are right?');
	perform pg_temp.mw_is('16: a name a member gave', (select string_agg(waits.name || ' ' || waits.named_by, ', ') from public.qorpera_waiting_in_threads(pg_temp.clp_company(), pg_temp.cis_dana()) as waits), (pg_temp.tr_thread()).name || ' member');
	set constraints all immediate;
	if not exists (select 1 from pg_attribute where attrelid = 'public.qorpera_threads'::regclass and attname = 'name_from' and not attisdropped) then
		execute 'alter table public.qorpera_threads add column name_from text'; end if;
	set local session_replication_role = replica;
	update public.qorpera_threads set name_from = 'agent';
	set local session_replication_role = origin;
	perform pg_temp.mw_is('16: and one the agent gave itself', (select string_agg(waits.named_by, ', ') from public.qorpera_waiting_in_threads(pg_temp.clp_company(), pg_temp.cis_dana()) as waits), 'company');
end $$;
