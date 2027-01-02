alter table public.qorpera_thread_entries add column letter jsonb check (jsonb_typeof(letter) = 'object' and letter ->> 'kind' in ('yes', 'no', 'corrected', 'again', 'left', 'unsure', 'failed', 'lapsed', 'fell'));
comment on column public.qorpera_thread_entries.letter is
	'20261001571000: what became of a letter, for the page: which kind of answer or end, which letter, and the word a member wrote with a no. The sentence beside it is the agent''s.';

create function public.qorpera_thread_letter_signed(p_thread_id uuid, p_seq bigint, p_review public.qorpera_action_reviews, p_kind text, p_word text default null, p_mail_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_call jsonb; v_mail public.qorpera_company_mail_outbox%rowtype;
begin
	if p_review.tool_name is distinct from 'send_mail' or p_seq is null then return; end if;
	v_call := public.qorpera_letter_call(p_review);
	select mail.* into v_mail from public.qorpera_company_mail_outbox as mail where mail.id = p_mail_id;
	update public.qorpera_thread_entries set letter = jsonb_build_object('kind', p_kind, 'letterId', coalesce(v_mail.id, p_review.id), 'to', coalesce(to_jsonb(v_mail.recipients_to), case when jsonb_typeof(v_call -> 'to') = 'array' then v_call -> 'to' end, '[]'),
		'subject', public.qorpera_one_line(coalesce(v_mail.subject, v_call ->> 'subject'), 200), 'word', nullif(btrim(p_word, E' \t\r\n'), '')) where thread_id = p_thread_id and seq = p_seq;
end $$;

drop function public.qorpera_letter_tells(public.qorpera_action_reviews, uuid, text, boolean);
create function public.qorpera_letter_tells(p_review public.qorpera_action_reviews, p_user_id uuid, p_says text, p_wakes boolean, p_kind text default null, p_mail_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread uuid; v_input uuid; v_seq bigint;
begin
	select thread.id into v_thread from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
	where wake.source_kind = 'worker-dispatch' and wake.run_id = p_review.run_id and thread.state <> 'ended' limit 1;
	if v_thread is not null then
		perform public.qorpera_threads_held(p_review.profile_id, v_thread);
		v_seq := public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_user_id,
			'from_name', left(coalesce(public.qorpera_company_member_name(p_review.profile_id, p_user_id), 'A member'), 160), 'word', true, 'wakes', p_wakes, 'says', p_says));
		if p_kind is not null then perform public.qorpera_thread_letter_signed(v_thread, v_seq, p_review, p_kind, null, p_mail_id); end if;
	elsif p_review.card_session_id is not null then
		insert into public.qorpera_session_inputs(session_id, client_input_id, kind, author_user_id, body, completed_at)
		select session.id, extensions.gen_random_uuid(), 'user_message', p_user_id, jsonb_build_object('text', p_says), clock_timestamp() from public.qorpera_shared_sessions as session where session.id = p_review.card_session_id and session.status = 'open'
		returning id into v_input;
		if v_input is not null then perform public.qorpera_append_admitted_input_events(p_review.card_session_id, array[v_input]); end if;
	end if;
end $$;
revoke all on function public.qorpera_thread_letter_signed(uuid, bigint, public.qorpera_action_reviews, text, text, uuid), public.qorpera_letter_tells(public.qorpera_action_reviews, uuid, text, boolean, text, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_answered constant text := 'public.qorpera_thread_question_answered(public.qorpera_action_reviews,boolean,text)';
	v_pass constant text := 'public.qorpera_thread_questions_pass(timestamptz)';
	v_failed constant text := 'public.qorpera_answer_failed_letter(uuid,uuid,boolean,boolean)';
	v_patches constant text[][] := array[
		array['public.qorpera_send_letter_corrected(uuid,uuid,text,text,uuid,bigint)', 'public.qorpera_letter_tells(v_review, auth.uid(), v_says, true)', $patch$public.qorpera_letter_tells(v_review, auth.uid(), v_says, true, 'corrected', v_done.mail_id)$patch$],
		array[v_failed, $patch$They have heard nothing from us.' end, true)$patch$, $patch$They have heard nothing from us.' end, true, 'left', p_mail_id)$patch$],
		array[v_failed, $patch$ once more. Do not send yours.', false)$patch$, $patch$ once more. Do not send yours.', false, 'again', v_correction.mail_id)$patch$],
		array['public.qorpera_letters_pass(timestamptz)', 'mail.recipients_to, public.qorpera_letter_maybe_out(mail) as maybe', 'mail.id as mail_id, mail.recipients_to, public.qorpera_letter_maybe_out(mail) as maybe'],
		array['public.qorpera_letters_pass(timestamptz)', $patch$or to leave it.' end, true)$patch$, $patch$or to leave it.' end, true, case when v_failed.maybe then 'unsure' else 'failed' end, v_failed.mail_id)$patch$],
		array[v_answered, $patch$perform public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_review.answered_by_user_id$patch$,
			$patch$perform public.qorpera_thread_letter_signed(v_thread, public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_review.answered_by_user_id$patch$],
		array[v_answered, $patch$'says', v_says));$patch$, $patch$'says', v_says)), p_review, case when p_review.answer = 'deny' then 'no' else 'yes' end, v_words,
		(select mail.id from public.qorpera_company_mail_outbox as mail where v_goes and mail.run_id = p_review.run_id and mail.call_id = p_review.call_id));$patch$],
		array[v_pass, $patch$perform public.qorpera_thread_platform_says(v_thread, 'said', format('The yes to %s has lapsed$patch$, $patch$perform public.qorpera_thread_letter_signed(v_thread, public.qorpera_thread_platform_says(v_thread, 'said', format('The yes to %s has lapsed$patch$],
		array[v_pass, $patch$'FMDD Mon')), null, true, false);$patch$, $patch$'FMDD Mon')), null, true, false), v_review, 'lapsed');$patch$],
		array[v_pass, $patch$perform public.qorpera_thread_platform_says(v_thread, 'said', format('About %s, which waited for a yes$patch$, $patch$perform public.qorpera_thread_letter_signed(v_thread, public.qorpera_thread_platform_says(v_thread, 'said', format('About %s, which waited for a yes$patch$],
		array[v_pass, $patch$public.qorpera_thread_question_says(v_review), v_why), null, true, true);$patch$, $patch$public.qorpera_thread_question_says(v_review), v_why), null, true, true), v_review, 'fell');$patch$],
		array['public.qorpera_thread_entry(public.qorpera_thread_entries)', $patch$'withdraws', p_entry.withdraws, $patch$, $patch$'withdraws', p_entry.withdraws, 'letter', p_entry.letter, $patch$]];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		-- WHY: two cuts in one statement are only right together, so a function is put in place once all of its cuts are made.
		if v_i = 1 or v_patches[v_i][1] <> v_patches[v_i - 1][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001571000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i][1] <> v_patches[v_i + 1][1] then execute v_definition; end if;
	end loop;
end $do$;
