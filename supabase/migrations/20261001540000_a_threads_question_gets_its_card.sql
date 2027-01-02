-- What a thread has to ask a member gets its card, and the answer reaches the thread. Background workers of an agent make no
-- cards, because they report to the agent that started them. A thread reports to nobody: without a card nobody could say yes,
-- not even to its first letter to somebody. A yes to a letter sends exactly the letter that was shown. A yes to anything else
-- wakes the thread, which makes that call again. A no wakes it with the member's words.

do $$
begin
	if to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001540000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_questions(uuid)') is not null then
		raise exception '20261001540000_a_threads_question_gets_its_card is already applied' using errcode = '55000'; end if;
end $$;

create function public.qorpera_thread_questions(p_thread_id uuid)
returns setof public.qorpera_action_reviews language sql stable security definer set search_path = '' as $$
	select review.* from public.qorpera_threads as thread cross join lateral public.qorpera_thread_runs(thread) as ran(run_id) join public.qorpera_action_reviews as review on review.run_id = ran.run_id
	where thread.id = p_thread_id and review.decision = 'ask' and review.answer is null and review.card_session_id is not null
$$;

create function public.qorpera_thread_question_says(p_review public.qorpera_action_reviews)
returns text language sql stable security definer set search_path = '' as $$
	select case when p_review.tool_name = 'send_mail' then 'your letter to ' || coalesce(nullif(array_to_string((public.qorpera_mail_call_recipients(p_review.action ->> 'arguments'))[1:3], ', '), ''), 'somebody') || ', '
			|| to_jsonb(left(coalesce(public.qorpera_letter_call(p_review) ->> 'subject', 'No subject'), 120))::text
		else to_jsonb(left(coalesce(nullif(btrim(p_review.action ->> 'title'), ''), p_review.tool_name), 160))::text end
$$;

-- WHY: a letter with files is not sent by the yes itself. Only a round of the thread may read them, so it sends such a letter as it does everything else.
create function public.qorpera_thread_letter_goes(p_review public.qorpera_action_reviews)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_review.tool_name = 'send_mail' and p_review.answer <> 'deny' and coalesce(public.qorpera_letter_call(p_review) -> 'attachments', '[]') = '[]'
$$;

create function public.qorpera_thread_approved(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('tool', given.tool_name, 'title', given.title, 'arguments', given.arguments, 'by', given.by_name, 'at', public.qorpera_thread_time(given.answered_at)) order by given.answered_at), '[]')
	from (select review.tool_name, left(coalesce(nullif(btrim(review.action ->> 'title'), ''), review.tool_name), 160) as title, review.action ->> 'arguments' as arguments,
			public.qorpera_threads_member_name(review.profile_id, review.answered_by_user_id) as by_name, review.answered_at
		from public.qorpera_thread_runs(p_thread) as ran(run_id) join public.qorpera_action_reviews as review on review.run_id = ran.run_id
		where review.decision = 'ask' and review.answer in ('allow_once', 'always_allow') and review.consumed_at is null order by review.answered_at desc limit 8) as given
$$;

do $$
declare
	v_old constant text := pg_get_functiondef('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure);
	v_cut constant text[][] := array[
		array['public.qorpera_send_agent_mail(p_binding jsonb, p_call_id text, p_request jsonb)', 'public.qorpera_queue_agent_mail(p_run_id uuid, p_binding jsonb, p_call_id text, p_request jsonb)'],
		array[E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n\t-- Work the wake allows (acknowledged, the company neither paused nor being deleted, no final answer yet), by an\n\t-- agent, never a worker.\n\tperform public.qorpera_assert_wake_work_allowed(v_run.id);\n',
			E'\tselect run.* into strict v_run from public.qorpera_execution_runs as run where run.id = p_run_id;\n']];
	v_new text := v_old;
	v_i integer;
begin
	for v_i in 1 .. 2 loop
		if (char_length(v_old) - char_length(replace(v_old, v_cut[v_i][1], ''))) / char_length(v_cut[v_i][1]) <> 1 then
			raise exception '20261001540000 does not know qorpera_send_agent_mail any more (%)', v_i; end if;
		v_new := replace(v_new, v_cut[v_i][1], v_cut[v_i][2]);
	end loop;
	execute v_new;
end $$;

create or replace function public.qorpera_send_agent_mail(p_binding jsonb, p_call_id text, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_run constant public.qorpera_execution_runs := public.qorpera_native_tool_locked_run(p_binding);
begin
	-- Work the wake allows: acknowledged, the company neither paused nor being deleted, no final answer yet.
	perform public.qorpera_assert_wake_work_allowed(v_run.id);
	return public.qorpera_queue_agent_mail(v_run.id, p_binding, p_call_id, p_request);
end $$;

create function public.qorpera_thread_question_answered(p_review public.qorpera_action_reviews, p_held boolean, p_words text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread uuid; v_goes boolean; v_says text; v_words constant text := case when p_review.answer = 'deny' then nullif(btrim(p_words, E' \t\r\n'), '') end;
begin
	select thread.id into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(p_review.run_id)).id;
	-- WHY: a member who corrects a letter says it in words of their own, and the no behind it is not said as well.
	if v_thread is null or exists (select 1 from public.qorpera_letter_corrections as correction where correction.review_id = p_review.id) then return; end if;
	if char_length(v_words) > 2000 then raise exception 'These words are too long' using errcode = '22023'; end if;
	v_goes := public.qorpera_thread_letter_goes(p_review);
	if v_goes then
		if public.qorpera_company_execution_paused(p_review.profile_id) then raise exception 'Company execution is paused' using errcode = '55000'; end if;
		update public.qorpera_action_reviews set consumed_at = clock_timestamp(), consumed_run_id = p_review.run_id where id = p_review.id;
		perform public.qorpera_queue_agent_mail(p_review.run_id, null, p_review.call_id, public.qorpera_letter_call(p_review));
	end if;
	-- WHY: the letter comes first, so that the company's mail is locked before its threads, as when a member corrects one.
	perform public.qorpera_threads_held(p_review.profile_id, v_thread);
	if not exists (select 1 from public.qorpera_threads as thread where thread.id = v_thread and thread.state <> 'ended') then return; end if;
	v_says := public.qorpera_thread_question_says(p_review);
	v_says := case when p_review.answer = 'deny' then 'No to ' || v_says || '. It does not go ahead. Do not ask for the same again.' || coalesce(E'\n\n' || v_words, '')
		when v_goes then 'Yes to ' || v_says || '. It is on its way, word for word as you wrote it. Do not send it again.'
		when p_held then 'Yes to ' || v_says || '. Your call that waited for it goes ahead.'
		else 'Yes to ' || v_says || '. Make exactly that call again now. The yes counts once, and for nothing else.' end;
	perform public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_review.answered_by_user_id, 'from_name', public.qorpera_threads_member_name(p_review.profile_id, p_review.answered_by_user_id),
		'word', true, 'wakes', not v_goes and not (p_held and p_review.answer <> 'deny'), 'says', v_says));
	update public.qorpera_threads set rests_until = null, waited = 0 where id = v_thread and waited > 0;
end $$;

-- WHY: who pays for a thread may leave, or only read from then on. What waited for them would wait for ever.
create function public.qorpera_thread_questions_pass()
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_action_reviews as review set approver_scope = 'owners_admins', approver_user_id = null
	where review.id in (select open.id from public.qorpera_action_reviews as open join public.qorpera_wake_occurrences as wake on wake.run_id = open.run_id and wake.source_kind = 'worker-dispatch' and public.qorpera_thread_worker(wake.source_id)
		where open.decision = 'ask' and open.answer is null and open.card_session_id is not null and open.approver_scope = 'member'
			and not exists (select 1 from public.qorpera_profile_members as member where member.profile_id = open.profile_id and member.user_id = open.approver_user_id and member.role <> 'viewer') for update of open skip locked)
$$;

do $$
declare
	v_answer constant text := 'public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)';
	v_patches constant text[][] := array[
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'\t\t\twhere wake.run_id = v_run.id and wake.source_kind = ''worker-dispatch'')\n', E'\t\t\twhere wake.run_id = v_run.id and wake.source_kind = ''worker-dispatch'' and not public.qorpera_thread_worker(wake.source_id))\n'],
		array[v_answer, E'\tv_pending_inputs integer; v_pending_body_bytes bigint;\n', E'\tv_pending_inputs integer; v_pending_body_bytes bigint; v_held boolean;\n'],
		array[v_answer, E'\telsif p_rule_text is not null then\n', E'\telsif p_rule_text is not null and not (p_answer = ''deny'' and public.qorpera_thread_worker((public.qorpera_run_worker(v_review.run_id)).id)) then\n'],
		-- WHY: the thread hears the answer by itself. The agent in whose conversation the card stands has nothing to do with it, and nobody's plan pays for a run there.
		array[v_answer, E'\tselect room.* into v_room from public.qorpera_company_rooms as room\n\twhere room.session_id = v_session.id and room.bound_staff_agent_id is not null;\n',
			E'\tv_held := not v_wake;\n\tif public.qorpera_thread_worker((public.qorpera_run_worker(v_review.run_id)).id) then v_wake := false; end if;\n\tselect room.* into v_room from public.qorpera_company_rooms as room\n\twhere room.session_id = v_session.id and room.bound_staff_agent_id is not null;\n'],
		array[v_answer, E'\t\twoken_at = case when v_wake then clock_timestamp() end\n\twhere id = p_review_id returning * into v_review;\n', E'\t\twoken_at = case when v_wake then clock_timestamp() end\n\twhere id = p_review_id returning * into v_review;\n\tperform public.qorpera_thread_question_answered(v_review, v_held, p_rule_text);\n'],
		array['public.qorpera_thread_round_ends(bigint,timestamptz)', E'and exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = v_thread.id and piece.state = ''waiting'');',
			E'and (exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = v_thread.id and piece.state = ''waiting'') or exists (select 1 from public.qorpera_thread_questions(v_thread.id)));'],
		array['public.qorpera_threads_company_pass(uuid,timestamptz)', E'thread.waited > 0 and (not exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = thread.id and piece.state = ''waiting'')\n',
			E'thread.waited > 0 and (not exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = thread.id and piece.state = ''waiting'') and not exists (select 1 from public.qorpera_thread_questions(thread.id))\n'],
		array['public.qorpera_surface_claim_due_automations(integer)', E'\tperform public.qorpera_threads_pass(v_now);\n', E'\tperform public.qorpera_thread_questions_pass();\n\tperform public.qorpera_threads_pass(v_now);\n'],
		array['public.qorpera_thread_waits_for(uuid)', E'select ''Waits for a yes: '' || string_agg(format(''"%s"%s since %s UTC'', left(piece.title, 120), case when piece.parts > 1 then '' and '' || piece.parts - 1 || '' before it'' else '''' end,\n', E'select ''Waits for a yes: '' || string_agg(format(''%s%s since %s UTC'', piece.title, case when piece.parts > 1 then '' and '' || piece.parts - 1 || '' before it'' else '''' end,\n'],
		array['public.qorpera_thread_waits_for(uuid)', E'from (select hand_in.title, ', E'from (select ''"'' || left(hand_in.title, 120) || ''"'' as title, '],
		array['public.qorpera_thread_waits_for(uuid)', E'hand_in.state = ''waiting'' order by since limit 8) as piece', E'hand_in.state = ''waiting''\n\t\tunion all select public.qorpera_thread_question_says(question), 1, question.created_at from public.qorpera_thread_questions(p_thread_id) as question order by since limit 8) as piece'],
		array['public.qorpera_thread_turn(jsonb)', E'''sentLetters'', public.qorpera_thread_sent_letters(v_thread, 8),', E'''sentLetters'', public.qorpera_thread_sent_letters(v_thread, 8), ''approved'', public.qorpera_thread_approved(v_thread),'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'mail.subject, own.words_by, case when', E'mail.subject, own.words_by, (select case when correction.left_at is null then ''waits'' else ''left'' end from public.qorpera_letter_corrections as correction where correction.mail_id = mail.id) as resend, case when'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'public.qorpera_thread_letter_subject(review.action ->> ''arguments''), null, case when', E'public.qorpera_thread_letter_subject(review.action ->> ''arguments''), null, null, case when'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'else jsonb_build_object(''wordsBy'', left(late.words_by, 160)) end order by', E'else jsonb_build_object(''wordsBy'', left(late.words_by, 160)) end\n\t\t|| case when late.resend is null or late.state not in (''not_sent'', ''maybe_sent'') then ''{}''::jsonb else jsonb_build_object(''resend'', late.resend) end order by']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if v_i = 1 or v_patches[v_i - 1][1] <> v_patches[v_i][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001540000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i + 1][1] <> v_patches[v_i][1] then execute v_definition; end if;
	end loop;
end $$;

revoke all on function public.qorpera_thread_questions(uuid), public.qorpera_thread_question_says(public.qorpera_action_reviews), public.qorpera_thread_letter_goes(public.qorpera_action_reviews), public.qorpera_thread_approved(public.qorpera_threads),
	public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb), public.qorpera_thread_question_answered(public.qorpera_action_reviews,boolean,text), public.qorpera_thread_questions_pass()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
