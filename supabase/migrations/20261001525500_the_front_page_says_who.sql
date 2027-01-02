set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_take_back_change(uuid)') is null or to_regprocedure('public.qorpera_thread_why_code(text)') is null then
		raise exception '20261001525500 needs 20261001525000 and 20261001524200'; end if;
end $$;

create or replace function public.qorpera_thread_why_code(p_why text)
returns text language sql immutable set search_path = '' as $$
	select case when p_why is null then null
		when p_why = 'Threads are switched off in this company.' then 'switched_off'
		when p_why = 'The company is paused.' then 'company_paused'
		when p_why = 'The company has no computer hours left.' then 'no_hours'
		when p_why like '%Claude plan does not pay for the company''s own work now, so this thread only answers.' then 'not_payer'
		when p_why like 'The Claude plan that pays is used up%' then 'used_up'
		when p_why = 'The Claude plan that pays needs somebody to sign in again.' then 'sign_in'
		when p_why = 'No Claude plan can pay for this company''s own work right now.' then 'no_plan'
		when p_why = 'The company has used its share of the Claude plan for now.' then 'share_used'
		when p_why = 'Nobody knows yet how much of the Claude plan is left.' then 'room_unknown'
		when p_why = 'No machine has taken its turn yet.' then 'no_machine'
		when p_why like 'Could not start since %' then 'could_not_start'
		when p_why like 'Qorpera was restarted in the middle of its last %' then 'restarted'
		when p_why = 'The nightly copy of the company''s files comes first.' then 'nightly_copy'
		when p_why like 'Three rounds moved nothing.%' then 'back_empty'
		when p_why like 'Three rounds only found out what is not so, and nobody took any of it up.%' then 'back_unheard'
		when p_why like 'Five rounds in a row broke off.%' then 'back_broke'
		when p_why like 'It calls its goal reached.%' then 'back_reached'
		when p_why like 'It calls its goal wrong.%' then 'back_wrong'
		when p_why like 'It calls its goal stuck.%' then 'back_stuck'
		else 'other' end
$$;

create function public.qorpera_thread_why_own(p_why text)
returns text language sql immutable set search_path = '' as $$
	select case when public.qorpera_thread_why_code(p_why) like 'back\_%' then nullif(btrim(regexp_replace(p_why, '^[^.]*\.\s*', '')), '') end
$$;

create function public.qorpera_hand_in_answered(p_change_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when change.status in ('merging', 'merged', 'reverted') and public.qorpera_change_has_a_yes(change)
			then jsonb_build_object('yes', true, 'byUserId', change.approved_by_user_id, 'at', public.qorpera_thread_time(coalesce(change.resolved_at, change.created_at)))
		when change.status = 'discarded' then jsonb_build_object('yes', false, 'byUserId', null, 'at', public.qorpera_thread_time(coalesce(change.resolved_at, change.created_at))) end
	from public.qorpera_surface_changes as change where change.id = p_change_id
$$;

create function public.qorpera_letter_call(p_review public.qorpera_action_reviews)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when jsonb_typeof(read.call -> 'input') = 'object' then read.call -> 'input' else coalesce(read.call, '{}') end
	from (select public.qorpera_mail_json_object(p_review.action ->> 'arguments') as call) as read
$$;

create function public.qorpera_letter_addresses(p_call jsonb, p_key text)
returns jsonb language sql immutable set search_path = '' as $$
	select coalesce(jsonb_agg(item.value order by item.place), '[]') from jsonb_array_elements(case when jsonb_typeof(p_call -> p_key) = 'array' then p_call -> p_key else '[]' end) with ordinality as item(value, place)
	where jsonb_typeof(item.value) = 'string'
$$;

create function public.qorpera_letter_may_answer(p_review public.qorpera_action_reviews)
returns boolean language sql stable security definer set search_path = '' as $$
	select (p_review.approver_scope = 'member' and p_review.approver_user_id = auth.uid() or p_review.approver_scope = 'owners_admins' and public.qorpera_can_authorize_profile(p_review.profile_id))
		and p_review.card_session_id is not null and public.qorpera_can_write_session(p_review.card_session_id)
$$;

create function public.qorpera_letters_waiting(p_profile_id uuid)
returns setof public.qorpera_action_reviews language sql stable security definer set search_path = '' as $$
	select review.* from public.qorpera_action_reviews as review where review.profile_id = p_profile_id and review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is null and review.consumed_at is null
		and jsonb_typeof(review.action -> 'arguments') = 'string' and public.qorpera_letter_may_answer(review)
$$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $patch$'whyCode', public.qorpera_thread_why_code(standing.why),$patch$,
		$patch$'whyCode', public.qorpera_thread_why_code(standing.why), 'whyOwn', public.qorpera_thread_why_own(standing.why),$patch$],
	array['public.qorpera_read_thread(uuid,bigint,integer)', $patch$'takeBack', public.qorpera_take_back_told(hand_in.change_id),$patch$,
		$patch$'takeBack', public.qorpera_take_back_told(hand_in.change_id), 'answered', public.qorpera_hand_in_answered(hand_in.change_id),$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$		'mailsSent', (select count(*)::integer$patch$, $patch$		'mailsWait', (select count(*)::integer from public.qorpera_letters_waiting(p_profile_id) where p_user_id = auth.uid()),
		'mailsSent', (select count(*)::integer$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$in (select run.run_id from run) else review.created_at > v_since end$patch$, $patch$in (select run.run_id from run) else true end$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$left(coalesce(asked.call #>> '{input,text}', asked.call ->> 'text'), 16000)$patch$,
		$patch$coalesce(asked.call #>> '{input,text}', asked.call ->> 'text'), 'cut', false$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$'text', left(mail.body, 16000),$patch$,
		$patch$'text', mail.body, 'cut', false,$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$'to', to_jsonb(public.qorpera_mail_call_recipients(asked.action ->> 'arguments')), 'cc', '[]'::jsonb,$patch$,
		$patch$'to', public.qorpera_letter_addresses(public.qorpera_letter_call(asked.itself), 'to'), 'cc', public.qorpera_letter_addresses(public.qorpera_letter_call(asked.itself), 'cc'), 'bcc', public.qorpera_letter_addresses(public.qorpera_letter_call(asked.itself), 'bcc'),$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$'cc', to_jsonb(mail.recipients_cc),$patch$,
		$patch$'cc', to_jsonb(mail.recipients_cc), 'bcc', '[]'::jsonb,$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$'answerIn', case when (asked.approver_scope = 'member' and asked.approver_user_id = auth.uid() or asked.approver_scope = 'owners_admins' and public.qorpera_can_authorize_profile(asked.profile_id))
				and asked.card_session_id is not null and public.qorpera_can_write_session(asked.card_session_id) then asked.card_session_id end)$patch$,
		$patch$'answerIn', case when public.qorpera_letter_may_answer(asked.itself) then asked.card_session_id end)$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$select review.*, public.qorpera_mail_json_object(review.action ->> 'arguments') as call from$patch$,
		$patch$select review.*, review as itself, public.qorpera_mail_json_object(review.action ->> 'arguments') as call from$patch$],
	array['public.qorpera_letter_answers(public.qorpera_company_mail_outbox)', $patch$left(answer.message ->> 'text', 16000) end)$patch$,
		$patch$left(answer.message ->> 'text', 16000) end, 'cut', answer.hidden is not true and char_length(answer.message ->> 'text') > 16000)$patch$],
	array['public.qorpera_read_session_page(uuid)', $patch$'title', public.qorpera_one_line(change.title, 160),
				'says', public.qorpera_one_line(coalesce(handed.notice, change.summary), 600),$patch$,
		$patch$'title', case when change.status in ('staged', 'conflicted') then change.title else public.qorpera_one_line(change.title, 160) end,
				'says', case when change.status in ('staged', 'conflicted') then coalesce(handed.notice, change.summary) else public.qorpera_one_line(coalesce(handed.notice, change.summary), 600) end,$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$public.qorpera_change_undone(change) as undone$patch$,
		$patch$public.qorpera_change_undone(change) as undone, change.resolved_at as yes_at$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$			'withoutYes', count(*) filter (where not out.said_yes)) as told$patch$,
		$patch$			'withoutYes', count(*) filter (where not out.said_yes), 'yours', count(*) filter (where out.said_yes and out.approved_by_user_id = p_user_id),
			'yoursAt', max(out.yes_at) filter (where out.said_yes and out.approved_by_user_id = p_user_id)) as told$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001525500: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_thread_why_code(text), public.qorpera_thread_why_own(text), public.qorpera_hand_in_answered(uuid),
	public.qorpera_letter_call(public.qorpera_action_reviews), public.qorpera_letter_addresses(jsonb, text), public.qorpera_letter_may_answer(public.qorpera_action_reviews), public.qorpera_letters_waiting(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
