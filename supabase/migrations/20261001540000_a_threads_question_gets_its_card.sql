-- What a thread has to ask a member gets its card, and the answer reaches the thread. Background workers of an agent make no
-- cards, because they report to the agent that started them. A thread reports to nobody: without a card nobody could say yes,
-- not even to its first letter to somebody. A yes to a letter sends exactly the letter that was shown. A yes to anything else
-- wakes the thread, which makes that call again within 7 days. A no wakes it with the member's words.

do $$
begin
	if to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001540000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_questions(uuid)') is not null then
		raise exception '20261001540000_a_threads_question_gets_its_card is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_action_reviews add column lapsed_at timestamptz check (lapsed_at is null or answer in ('allow_once', 'always_allow') and consumed_at is null);
comment on column public.qorpera_action_reviews.lapsed_at is 'When a yes that a thread did not use within 7 days stopped counting.';
alter table public.qorpera_action_reviews add column closed_why text check (closed_why is null or answer = 'deny' and answered_by_user_id is null and char_length(closed_why) <= 2000);
comment on column public.qorpera_action_reviews.closed_why is 'Why nobody can say yes to a thread''s letter any more: what it promises no longer holds.';
create table public.qorpera_letter_promises (
	review_id uuid not null references public.qorpera_action_reviews(id) on delete cascade,
	agreement_id uuid not null references public.qorpera_agreements(id) on delete cascade,
	version integer not null,
	taken_by_name text,
	primary key (review_id, agreement_id)
);
comment on table public.qorpera_letter_promises is 'The agreements a thread''s letter could promise when it was judged, as far as they are with one of its receivers or nobody knows with whom.';
alter table public.qorpera_letter_promises enable row level security;
revoke all on public.qorpera_letter_promises from public, anon, authenticated, service_role, qorpera_secret_broker;
create index qorpera_action_reviews_unused on public.qorpera_action_reviews (answered_at) where answer in ('allow_once', 'always_allow') and consumed_at is null and lapsed_at is null;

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
	select p_review.tool_name = 'send_mail' and coalesce(public.qorpera_letter_call(p_review) -> 'attachments', '[]') = '[]'
$$;

create function public.qorpera_thread_approved(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('tool', given.tool_name, 'title', given.title, 'arguments', given.arguments, 'by', given.by_name, 'at', public.qorpera_thread_time(given.answered_at), 'until', public.qorpera_thread_time(given.answered_at + interval '7 days')) order by given.answered_at), '[]')
	from (select review.tool_name, left(coalesce(nullif(btrim(review.action ->> 'title'), ''), review.tool_name), 160) as title, review.action ->> 'arguments' as arguments,
			public.qorpera_threads_member_name(review.profile_id, review.answered_by_user_id) as by_name, review.answered_at
		from public.qorpera_thread_runs(p_thread) as ran(run_id) join public.qorpera_action_reviews as review on review.run_id = ran.run_id
		where review.decision = 'ask' and review.answer in ('allow_once', 'always_allow') and review.consumed_at is null and review.lapsed_at is null order by review.answered_at desc limit 8) as given
$$;

create function public.qorpera_letter_promises_noted(p_review public.qorpera_action_reviews)
returns void language sql security definer set search_path = '' as $$
	insert into public.qorpera_letter_promises(review_id, agreement_id, version, taken_by_name)
	select p_review.id, agreement.id, agreement.version, agreement.taken_by_name from public.qorpera_threads as thread join public.qorpera_agreements as agreement on agreement.thread_id = thread.id
	where p_review.tool_name = 'send_mail' and p_review.decision = 'ask' and thread.worker_id = (public.qorpera_run_worker(p_review.run_id)).id
		and public.qorpera_agreement_may_promise(agreement) and coalesce(public.qorpera_agreement_over_at(agreement) > clock_timestamp(), true)
		and (coalesce(agreement.outside_reach, '') not like '%@%' or lower(btrim(agreement.outside_reach)) in (select lower(receiver.address) from unnest(public.qorpera_mail_call_recipients(p_review.action ->> 'arguments')) as receiver(address)))
$$;

create function public.qorpera_letter_promise_fell(p_review public.qorpera_action_reviews)
returns text language sql stable security definer set search_path = '' as $$
	select 'Not sent. ' || string_agg(case when agreement.cancelled_at is not null then format('Agreement %s was called off.', agreement.number)
			when agreement.ended_at is not null or public.qorpera_agreement_over_at(agreement) <= clock_timestamp() then format('Agreement %s is over.', agreement.number)
			when agreement.version <> promise.version then format('Agreement %s has been changed since this letter was written.', agreement.number)
			else format('%s had taken agreement %s and can''t any more, so it is an offer again.', coalesce(promise.taken_by_name, 'Somebody'), agreement.number) end, ' ' order by agreement.number)
	from public.qorpera_letter_promises as promise join public.qorpera_agreements as agreement on agreement.id = promise.agreement_id
	where promise.review_id = p_review.id and (agreement.version <> promise.version or not public.qorpera_agreement_may_promise(agreement) or public.qorpera_agreement_over_at(agreement) <= clock_timestamp())
$$;

create function public.qorpera_thread_letter_already(p_run_id uuid, p_receivers text[], p_request jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
	select public.qorpera_agent_mail_receipt(same.mail, (same.mail).in_reply_to is not null) || jsonb_build_object('runId', p_run_id, 'already', jsonb_build_object('at', public.qorpera_thread_time((same.mail).created_at), 'state', same.state,
		'says', format(case when same.words_by is null then 'You have sent this very letter already, on %2$s UTC. ' else '%1$s has changed this letter and sent it already, on %2$s UTC. ' end, same.words_by, to_char((same.mail).created_at at time zone 'UTC', 'FMDD Mon HH24:MI'))
			|| case same.state when 'sent' then 'It went out.' when 'maybe_sent' then 'Nobody knows whether it arrived.' else 'It is on its way.' end || ' No second one was sent.'))
	from (select mail, own.words_by, case when mail.status = 'sent' then 'sent' when public.qorpera_letter_maybe_out(mail) then 'maybe_sent' else 'on_its_way' end as state
		from public.qorpera_threads as thread cross join lateral public.qorpera_thread_mails(thread) as own join public.qorpera_company_mail_outbox as mail on mail.id = own.mail_id
		left join public.qorpera_letter_corrections as correction on correction.mail_id = mail.id left join public.qorpera_action_reviews as review on review.id = correction.review_id
		cross join lateral (select public.qorpera_letter_call(review) as call) as first cross join lateral (select btrim(regexp_replace(p_request ->> 'text', '\s+', ' ', 'g')) as words) as written
		where thread.worker_id = (public.qorpera_run_worker(p_run_id)).id and mail.created_at > clock_timestamp() - interval '7 days' and (mail.status not in ('failed', 'cancelled') or public.qorpera_letter_maybe_out(mail))
			and mail.attachments = '[]' and coalesce(p_request -> 'attachments', '[]') = '[]'
			and array(select distinct lower(one) from unnest(p_receivers) as one order by 1) = array(select distinct lower(one) from unnest(case when review.id is null then mail.recipients_to || mail.recipients_cc else public.qorpera_mail_call_recipients(review.action ->> 'arguments') end) as one order by 1)
			and btrim(regexp_replace(p_request ->> 'subject', '\s+', ' ', 'g')) = btrim(regexp_replace(case when review.id is null then mail.subject else first.call ->> 'subject' end, '\s+', ' ', 'g'))
			-- WHY: the same words may answer a letter of theirs that the first did not answer. A letter that answers nothing is a second copy either way.
			and (p_request ->> 'inReplyTo' is null or lower(p_request ->> 'inReplyTo') is not distinct from case when review.id is null then mail.in_reply_to_delivery_id::text else lower(first.call ->> 'inReplyTo') end)
			and case when review.id is null then starts_with(regexp_replace(mail.body, '\s+', ' ', 'g'), written.words || ' Written and sent by ') else written.words = btrim(regexp_replace(first.call ->> 'text', '\s+', ' ', 'g')) end
		order by mail.created_at desc limit 1) as same
$$;

do $$
declare
	v_old constant text := pg_get_functiondef('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure);
	v_cut constant text[][] := array[
		array['public.qorpera_send_agent_mail(p_binding jsonb, p_call_id text, p_request jsonb)', 'public.qorpera_queue_agent_mail(p_run_id uuid, p_binding jsonb, p_call_id text, p_request jsonb)'],
		array[E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n\t-- Work the wake allows (acknowledged, the company neither paused nor being deleted, no final answer yet), by an\n\t-- agent, never a worker.\n\tperform public.qorpera_assert_wake_work_allowed(v_run.id);\n',
			E'\tselect run.* into strict v_run from public.qorpera_execution_runs as run where run.id = p_run_id;\n'],
		array[E'\tv_thread text;\nbegin\n', E'\tv_thread text;\n\tv_already jsonb;\nbegin\n'],
		array[E'\tperform pg_advisory_xact_lock(hashtextextended(''qorpera-company-mail:'' || v_run.profile_id::text, 0));\n', E'\tperform pg_advisory_xact_lock(hashtextextended(''qorpera-company-mail:'' || v_run.profile_id::text, 0));\n'
			|| E'\t-- WHY: a thread that has forgotten its letter writes it again under a new call. It gets the receipt of the first, and the customer gets one letter.\n'
			|| E'\tv_already := public.qorpera_thread_letter_already(v_run.id, v_to || v_cc, p_request);\n\tif v_already is not null then return v_already; end if;\n']];
	v_new text := v_old;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_cut, 1) loop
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
declare v_thread uuid; v_goes boolean; v_says text; v_fell text; v_sent jsonb; v_words constant text := case when p_review.answer = 'deny' then nullif(btrim(p_words, E' \t\r\n'), '') end;
begin
	select thread.id into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(p_review.run_id)).id;
	-- WHY: a member who corrects a letter says it in words of their own, and the no behind it is not said as well.
	if v_thread is null or exists (select 1 from public.qorpera_letter_corrections as correction where correction.review_id = p_review.id) then return; end if;
	if char_length(v_words) > 2000 then raise exception 'These words are too long' using errcode = '22023'; end if;
	v_goes := p_review.answer <> 'deny' and public.qorpera_thread_letter_goes(p_review);
	if v_goes then
		if public.qorpera_company_execution_paused(p_review.profile_id) then raise exception 'Company execution is paused' using errcode = '55000'; end if;
		if not public.qorpera_agreement_mails_on() then raise exception 'Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.' using errcode = '55000'; end if;
		v_fell := public.qorpera_letter_promise_fell(p_review);
		if v_fell is not null then raise exception '%', v_fell using errcode = '55000'; end if;
		update public.qorpera_action_reviews set consumed_at = clock_timestamp(), consumed_run_id = p_review.run_id where id = p_review.id;
		v_sent := public.qorpera_queue_agent_mail(p_review.run_id, null, p_review.call_id, public.qorpera_letter_call(p_review));
	end if;
	-- WHY: the letter comes first, so that the company's mail is locked before its threads, as when a member corrects one.
	perform public.qorpera_threads_held(p_review.profile_id, v_thread);
	if not exists (select 1 from public.qorpera_threads as thread where thread.id = v_thread and thread.state <> 'ended') then return; end if;
	v_says := public.qorpera_thread_question_says(p_review);
	v_says := case when p_review.answer = 'deny' then 'No to ' || v_says || '. It does not go ahead. Do not ask for the same again.' || coalesce(E'\n\n' || v_words, '')
		when v_sent ? 'already' then 'Yes to ' || v_says || '. ' || (v_sent #>> '{already,says}')
		when v_goes then 'Yes to ' || v_says || '. It is on its way, word for word as you wrote it. Do not send it again.'
		when p_held then 'Yes to ' || v_says || '. Your call that waited for it goes ahead.'
		else 'Yes to ' || v_says || '. You may make exactly that call now, once, and nothing else. The yes lapses after 7 days.' end;
	perform public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_review.answered_by_user_id, 'from_name', public.qorpera_threads_member_name(p_review.profile_id, p_review.answered_by_user_id),
		'word', true, 'wakes', not v_goes and not (p_held and p_review.answer <> 'deny'), 'says', v_says));
	update public.qorpera_threads set rests_until = null, waited = 0 where id = v_thread and waited > 0;
end $$;

create function public.qorpera_thread_questions_pass(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_review public.qorpera_action_reviews; v_thread uuid; v_session public.qorpera_shared_sessions; v_why text; v_input uuid;
begin
	-- WHY: who pays for a thread may leave, or only read from then on. What waited for them would wait for ever.
	update public.qorpera_action_reviews as review set approver_scope = 'owners_admins', approver_user_id = null
	where review.id in (select open.id from public.qorpera_action_reviews as open join public.qorpera_wake_occurrences as wake on wake.run_id = open.run_id and wake.source_kind = 'worker-dispatch' and public.qorpera_thread_worker(wake.source_id)
		where open.decision = 'ask' and open.answer is null and open.card_session_id is not null and open.approver_scope = 'member'
			and not exists (select 1 from public.qorpera_profile_members as member where member.profile_id = open.profile_id and member.user_id = open.approver_user_id and member.role <> 'viewer') for update of open skip locked);
	for v_review in select given.* from public.qorpera_action_reviews as given join public.qorpera_wake_occurrences as wake on wake.run_id = given.run_id and wake.source_kind = 'worker-dispatch' and public.qorpera_thread_worker(wake.source_id)
		where given.answer in ('allow_once', 'always_allow') and given.consumed_at is null and given.lapsed_at is null and given.answered_at <= p_at - interval '7 days' order by given.profile_id, given.answered_at limit 50 for update of given skip locked loop
		update public.qorpera_action_reviews set lapsed_at = p_at where id = v_review.id;
		select thread.id into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(v_review.run_id)).id and thread.state <> 'ended';
		continue when not found;
		perform public.qorpera_thread_platform_says(v_thread, 'said', format('The yes to %s has lapsed: it was given on %s. Ask again if it is still needed.', public.qorpera_thread_question_says(v_review), to_char(v_review.answered_at at time zone 'UTC', 'FMDD Mon')), null, true, false);
	end loop;
	-- WHY: while no mails go out at all, a promise has not fallen. The yes is refused for as long, and the card waits.
	if not public.qorpera_agreement_mails_on() then return; end if;
	for v_review in select open.* from public.qorpera_action_reviews as open where open.decision = 'ask' and open.answer is null and open.card_session_id is not null and exists (select 1 from public.qorpera_letter_promises as promise where promise.review_id = open.id)
			and public.qorpera_letter_promise_fell(open) is not null order by open.profile_id, open.created_at limit 50 loop
		-- WHY: the conversation before the card, as when a member answers, and never waiting for either.
		select session.* into v_session from public.qorpera_shared_sessions as session where session.id = v_review.card_session_id for update skip locked;
		continue when not found;
		perform 1 from public.qorpera_action_reviews as review where review.id = v_review.id and review.answer is null for update skip locked;
		continue when not found;
		v_why := public.qorpera_letter_promise_fell(v_review);
		update public.qorpera_action_reviews set answer = 'deny', answered_at = p_at, closed_why = v_why where id = v_review.id;
		if v_session.status = 'open' then
			insert into public.qorpera_session_inputs (session_id, client_input_id, kind, author_user_id, body, completed_at) values (v_session.id, extensions.gen_random_uuid(), 'user_message', v_review.requester_user_id,
				jsonb_build_object('schema', 'qorpera.interaction-answer/v1', 'interactionId', v_review.id, 'surface', 'approval', 'outcome', 'declined', 'byPlatform', true, 'answer', jsonb_build_object('answer', 'deny', 'note', v_why)), p_at) returning id into v_input;
			perform public.qorpera_append_admitted_input_events(v_session.id, array[v_input]);
		end if;
		select thread.id into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(v_review.run_id)).id and thread.state <> 'ended';
		continue when not found;
		perform public.qorpera_thread_platform_says(v_thread, 'said', format('About %s, which waited for a yes: %s You may write a new one that fits how it stands now.', public.qorpera_thread_question_says(v_review), v_why), null, true, true);
		update public.qorpera_threads set rests_until = null, waited = 0 where id = v_thread and waited > 0;
	end loop;
end $$;

do $$
declare
	v_answer constant text := 'public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)';
	v_patches constant text[][] := array[
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'\t\t\twhere wake.run_id = v_run.id and wake.source_kind = ''worker-dispatch'')\n', E'\t\t\twhere wake.run_id = v_run.id and wake.source_kind = ''worker-dispatch'' and not public.qorpera_thread_worker(wake.source_id))\n'],
		array[v_answer, E'\tv_pending_inputs integer; v_pending_body_bytes bigint;\n', E'\tv_pending_inputs integer; v_pending_body_bytes bigint; v_held boolean;\n'],
		array[v_answer, E'\tif v_review.answer is not null then\n\t\traise exception ''This approval is already answered''', E'\tif v_review.closed_why is not null then raise exception ''%'', v_review.closed_why using errcode = ''55000''; end if;\n\tif v_review.answer is not null then\n\t\traise exception ''This approval is already answered'''],
		array[v_answer, E'\telsif p_rule_text is not null then\n', E'\telsif p_rule_text is not null and not (p_answer = ''deny'' and public.qorpera_thread_worker((public.qorpera_run_worker(v_review.run_id)).id)) then\n'],
		-- WHY: the thread hears the answer by itself. The agent in whose conversation the card stands has nothing to do with it, and nobody's plan pays for a run there.
		array[v_answer, E'\tselect room.* into v_room from public.qorpera_company_rooms as room\n\twhere room.session_id = v_session.id and room.bound_staff_agent_id is not null;\n',
			E'\tv_held := not v_wake;\n\tif public.qorpera_thread_worker((public.qorpera_run_worker(v_review.run_id)).id) then v_wake := false; end if;\n\tselect room.* into v_room from public.qorpera_company_rooms as room\n\twhere room.session_id = v_session.id and room.bound_staff_agent_id is not null;\n'],
		array[v_answer, E'\t\twoken_at = case when v_wake then clock_timestamp() end\n\twhere id = p_review_id returning * into v_review;\n', E'\t\twoken_at = case when v_wake then clock_timestamp() end\n\twhere id = p_review_id returning * into v_review;\n\tperform public.qorpera_thread_question_answered(v_review, v_held, p_rule_text);\n'],
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'\t\tcase when v_card then clock_timestamp() + interval ''10 seconds'' end)\n\treturning * into v_review;\n', E'\t\tcase when v_card then clock_timestamp() + interval ''10 seconds'' end)\n\treturning * into v_review;\n\tperform public.qorpera_letter_promises_noted(v_review);\n'],
		array['public.qorpera_begin_action_review(jsonb,jsonb)', E'or (review.decision = ''ask'' and review.answer in (''allow_once'', ''always_allow''))\n', E'or (review.decision = ''ask'' and review.answer in (''allow_once'', ''always_allow'') and review.lapsed_at is null)\n'],
		array['public.qorpera_action_review_card(public.qorpera_action_reviews)', E'''details'', case when jsonb_typeof(p_review.action -> ''details'') = ''object'' then p_review.action -> ''details'' end,',
			E'''details'', case when public.qorpera_thread_worker((public.qorpera_run_worker(p_review.run_id)).id) and not public.qorpera_thread_letter_goes(p_review)\n\t\t\tthen case when jsonb_typeof(p_review.action -> ''details'') = ''object'' then p_review.action -> ''details'' else ''{}'' end || ''{"counts":"Once, within 7 days of the yes."}''\n\t\t\twhen jsonb_typeof(p_review.action -> ''details'') = ''object'' then p_review.action -> ''details'' end,'],
		array['public.qorpera_thread_round_ends(bigint,timestamptz)', E'and exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = v_thread.id and piece.state = ''waiting'');',
			E'and (exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = v_thread.id and piece.state = ''waiting'') or exists (select 1 from public.qorpera_thread_questions(v_thread.id)));'],
		array['public.qorpera_threads_company_pass(uuid,timestamptz)', E'thread.waited > 0 and (not exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = thread.id and piece.state = ''waiting'')\n',
			E'thread.waited > 0 and (not exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = thread.id and piece.state = ''waiting'') and not exists (select 1 from public.qorpera_thread_questions(thread.id))\n'],
		-- WHY: before every other pass, because it locks conversations, and who answers a card holds one while waiting for the company's threads.
		array['public.qorpera_surface_claim_due_automations(integer)', E'\tperform public.qorpera_agreements_pass(v_now);\n', E'\tperform public.qorpera_thread_questions_pass(v_now);\n\tperform public.qorpera_agreements_pass(v_now);\n'],
		array['public.qorpera_append_admitted_input_events(uuid,uuid[])', E'''answeredBy'', v_input.author_user_id\n', E'''answeredBy'', case when v_input.body -> ''byPlatform'' is distinct from ''true'' then v_input.author_user_id end\n'],
		array['public.qorpera_thread_waits_for(uuid)', E'select ''Waits for a yes: '' || string_agg(format(''"%s"%s since %s UTC'', left(piece.title, 120), case when piece.parts > 1 then '' and '' || piece.parts - 1 || '' before it'' else '''' end,\n', E'select ''Waits for a yes: '' || string_agg(format(''%s%s since %s UTC'', piece.title, case when piece.parts > 1 then '' and '' || piece.parts - 1 || '' before it'' else '''' end,\n'],
		array['public.qorpera_thread_waits_for(uuid)', E'from (select hand_in.title, ', E'from (select ''"'' || left(hand_in.title, 120) || ''"'' as title, '],
		array['public.qorpera_thread_waits_for(uuid)', E'hand_in.state = ''waiting'' order by since limit 8) as piece', E'hand_in.state = ''waiting''\n\t\tunion all select public.qorpera_thread_question_says(question), 1, question.created_at from public.qorpera_thread_questions(p_thread_id) as question order by since limit 8) as piece'],
		array['public.qorpera_thread_turn(jsonb)', E'''sentLetters'', public.qorpera_thread_sent_letters(v_thread, 8),', E'''sentLetters'', public.qorpera_thread_sent_letters(v_thread, 8), ''approved'', public.qorpera_thread_approved(v_thread),'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'mail.subject, own.words_by, case when', E'mail.subject, own.words_by, (select case when correction.left_at is null then ''waits'' else ''left'' end from public.qorpera_letter_corrections as correction where correction.mail_id = mail.id) as resend, case when'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'public.qorpera_thread_letter_subject(review.action ->> ''arguments''), null, case when', E'public.qorpera_thread_letter_subject(review.action ->> ''arguments''), null, null, case when'],
		array['public.qorpera_thread_sent_letters(public.qorpera_threads,integer)', E'review.answer is distinct from ''deny'' and review.consumed_at is null\n', E'review.answer is distinct from ''deny'' and review.consumed_at is null and review.lapsed_at is null\n'],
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
	public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb), public.qorpera_thread_question_answered(public.qorpera_action_reviews,boolean,text), public.qorpera_thread_questions_pass(timestamptz),
	public.qorpera_letter_promises_noted(public.qorpera_action_reviews), public.qorpera_letter_promise_fell(public.qorpera_action_reviews), public.qorpera_thread_letter_already(uuid,text[],jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
