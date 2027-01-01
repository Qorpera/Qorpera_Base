-- @fixture 1520_take_back_a_live_change.test.sql until "savepoint tb_ready;"
savepoint fp_ready;
do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_other uuid; v_more uuid; v jsonb; v_hand_in jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_site_settings set enabled = true, hosts_domain = 'qorpera.com', hosts_enabled = true, public_enabled = true;
	update public.qorpera_company_sites set is_public = true, current_version_id = coalesce(current_version_id, extensions.gen_random_uuid()) where id = (select surface.site_id from public.qorpera_surfaces as surface where surface.id = pg_temp.tb_shop());
	set local session_replication_role = origin;
	v := public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) #> '{live,0}';
	perform pg_temp.base_assert(v ->> 'changes' = '1' and v ->> 'yours' = '1' and v ->> 'yoursAt' is not null, 'her own yes is counted, with its time: ' || coalesce(v::text, public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp())::text));
	v_other := (select member.user_id from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role <> 'viewer' limit 1);
	perform pg_temp.base_assert(v_other is not null, 'the company has another member');
	v_more := pg_temp.tb_beside(v_change, 'By somebody else', 'a', 'b', clock_timestamp());
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set approved_by_user_id = v_other where id = v_more;
	set local session_replication_role = origin;
	v := public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) #> '{live,0}';
	perform pg_temp.base_assert(v ->> 'changes' = '2' and v ->> 'yours' = '1' and v ->> 'withoutYes' = '0', 'the yes of another member is not hers: ' || v::text);
	v := public.qorpera_company_day(pg_temp.clp_company(), v_other, now() - interval '1 day', clock_timestamp()) #> '{live,0}';
	perform pg_temp.base_assert(v ->> 'yours' = '1', 'and is theirs: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) ->> 'mailsWait' = '0', 'no letter waits');
	set local session_replication_role = replica;
	insert into public.qorpera_action_reviews select (jsonb_populate_record(null::public.qorpera_action_reviews, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', pg_temp.clp_company(), 'run_id', extensions.gen_random_uuid(),
		'call_id', letter.call_id, 'staff_agent_id', (select staff.staff_agent_id from public.qorpera_profile_staff as staff where staff.profile_id = pg_temp.clp_company() limit 1), 'tool_name', 'send_mail', 'effect', 'external',
		'argument_sha256', repeat('c', 64), 'decision', 'ask', 'rule_ids', '{}', 'built_in', 'none', 'reason', 'A first letter.', 'reviewer_model', 'm', 'approver_scope', letter.scope, 'approver_user_id', letter.approver, 'answer', letter.answer, 'answered_at', case when letter.answer is not null then now() end,
		'created_at', clock_timestamp() - interval '3 days', 'action', jsonb_build_object('title', 'Send an email', 'arguments', '{"from":"hello","to":["new@example.com"],"subject":"Old","text":"May I?"}')))).*
	from (values ('w1', 'owners_admins', null::uuid, null), ('w2', 'member', pg_temp.cis_dana(), null), ('w3', 'member', v_other, null), ('w4', 'owners_admins', null, 'deny')) as letter(call_id, scope, approver, answer);
	set local session_replication_role = origin;
	update public.qorpera_profile_members set role = 'contributor' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.base_assert(public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) ->> 'mailsWait' = '1', 'the letter that waits for her yes is counted');
	update public.qorpera_profile_members set role = 'admin' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	perform pg_temp.base_assert(public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) ->> 'mailsWait' = '2', 'and as an admin also those that wait for any of them, but nobody else''s and none that is answered');
	v := pg_temp.tr_dana(format('select public.qorpera_read_letters(%L, p_hours => 24)', pg_temp.clp_company()));
	perform pg_temp.base_assert((select count(*) = 3 from jsonb_array_elements(v -> 'letters') as letter(value) where letter.value ->> 'state' = 'waits' and letter.value ->> 'subject' = 'Old'), 'and however long they have waited, they are listed: ' || v::text);
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id));
	select item.value into v_hand_in from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'live';
	perform pg_temp.base_assert(v_hand_in #>> '{answered,yes}' = 'true' and v_hand_in #>> '{answered,byUserId}' = pg_temp.cis_dana()::text and v_hand_in #>> '{answered,at}' is not null, 'a card says who answered it: ' || v_hand_in::text);
	select item.value into v_hand_in from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'waiting';
	perform pg_temp.base_assert(v_hand_in -> 'answered' = 'null', 'and nobody has answered what waits');
	update public.qorpera_threads set state = 'back', why = 'Three rounds moved nothing. I do not know your hours.', due = null, due_at = null, due_binding = null, rests_until = null where id = (pg_temp.tr_thread()).id;
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'thread';
	perform pg_temp.base_assert(v ->> 'whyCode' = 'back_empty' and v ->> 'whyOwn' = 'I do not know your hours.', 'why it gives its goal back is a code, and its own sentence stands beside it: ' || v::text);
	perform pg_temp.base_assert((select bool_and(public.qorpera_thread_why_code(said.why) = said.code and public.qorpera_thread_why_own(said.why) is not distinct from said.own) from (values
		('Three rounds only found out what is not so, and nobody took any of it up. Ask Ida.', 'back_unheard', 'Ask Ida.'), ('Five rounds in a row broke off. The last one: busy', 'back_broke', 'The last one: busy'),
		('It calls its goal reached. Ten customers pay.', 'back_reached', 'Ten customers pay.'), ('It calls its goal stuck.', 'back_stuck', null), ('It calls its goal wrong. Nobody wants it.', 'back_wrong', 'Nobody wants it.'),
		('Qorpera was restarted in the middle of its last 3 rounds.', 'restarted', null), ('The company is paused.', 'company_paused', null), ('Something broke.', 'other', null)) as said(why, code, own)), 'each of them');
	perform pg_temp.base_assert(pg_get_functiondef('public.qorpera_thread_goes_back(uuid,text,boolean,timestamptz)'::regprocedure) is not null and (select count(*) = 4 from (values ('Three rounds moved nothing.'),
		('Three rounds only found out what is not so, and nobody took any of it up.'), ('Five rounds in a row broke off.'), ('It calls its goal ')) as said(words)
		where exists (select 1 from pg_proc as f where f.pronamespace = 'public'::regnamespace and f.proname like 'qorpera\_thread%' and f.proname not in ('qorpera_thread_why_code', 'qorpera_thread_why_own') and strpos(f.prosrc, said.words) > 0)),
		'the sentences are still the ones the database writes');
end $$;
rollback to savepoint fp_ready;
rollback;
