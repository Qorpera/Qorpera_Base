set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_runs(public.qorpera_threads)') is null or to_regprocedure('public.qorpera_member_mail_thread(uuid,text,jsonb)') is null then
		raise exception '20261001524400 needs 20261001524000 and company mail'; end if;
end $$;

create function public.qorpera_letter_answers(p_mail public.qorpera_company_mail_outbox)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('at', public.qorpera_thread_time(answer.received_at), 'fromName', answer.from_name, 'fromAddress', answer.from_address,
		'text', case when answer.hidden then null when jsonb_typeof(answer.message -> 'text') = 'string' then left(answer.message ->> 'text', 16000) end) order by answer.received_at), '[]')
	from (select received.received_at, received.from_name, received.from_address,
			coalesce(received.account, public.qorpera_mail_account(received.profile_id, received.environment_id, received.delivered_to)) is not null as hidden,
			case when delivery.body is not null then public.qorpera_mail_json_object(convert_from(delivery.body, 'UTF8')) end as message
		from public.qorpera_mail_received as received left join public.qorpera_event_deliveries as delivery on delivery.id = received.delivery_id
		where received.profile_id = p_mail.profile_id and received.thread_id = p_mail.thread and received.received_at > p_mail.created_at and received.automated is not true
			and not exists (select 1 from public.qorpera_company_mail_outbox as later where later.profile_id = p_mail.profile_id and later.thread = p_mail.thread and later.created_at > p_mail.created_at
				and later.created_at < received.received_at and (later.status <> 'cancelled' or later.attempt_count > 0))
		order by received.received_at limit 5) as answer
$$;

create function public.qorpera_read_letters(p_profile_id uuid, p_thread_id uuid default null, p_hours integer default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype; v_since timestamptz; v_letters jsonb; v_count integer;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null or public.qorpera_member_role(p_profile_id) is null then
		raise exception 'Company mail is unavailable' using errcode = '42501'; end if;
	if (p_thread_id is null) = (p_hours is null) or p_hours not between 1 and 168 then
		raise exception 'Letters are read for one thread, or for the last 1 to 168 hours' using errcode = '22023'; end if;
	if p_thread_id is not null then
		select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id and thread.profile_id = p_profile_id;
		if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	else v_since := clock_timestamp() - make_interval(hours => p_hours); end if;
	with run as materialized (
		select ran.run_id from public.qorpera_thread_runs(v_thread) as ran(run_id) where p_thread_id is not null
	), mail as materialized (
		select sent.* from public.qorpera_company_mail_outbox as sent
		where sent.profile_id = p_profile_id and (sent.status <> 'cancelled' or sent.attempt_count > 0)
			and case when p_thread_id is not null then sent.run_id in (select run.run_id from run) else coalesce(sent.settled_at, sent.created_at) > v_since and sent.created_at > v_since - interval '7 days' end
		order by sent.created_at desc limit 101
	), asked as materialized (
		select review.*, public.qorpera_mail_json_object(review.action ->> 'arguments') as call from public.qorpera_action_reviews as review
		where review.profile_id = p_profile_id and review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is null and review.consumed_at is null
			and jsonb_typeof(review.action -> 'arguments') = 'string' and case when p_thread_id is not null then review.run_id in (select run.run_id from run) else review.created_at > v_since end
		order by review.created_at desc limit 50
	), letter as (
		select mail.created_at as at, jsonb_build_object('letterId', mail.id, 'state', case mail.status when 'sent' then 'sent' when 'failed' then 'failed' when 'cancelled' then 'failed' else 'sending' end,
			'at', public.qorpera_thread_time(case when mail.status = 'sent' then coalesce(mail.settled_at, mail.created_at) else mail.created_at end), 'to', to_jsonb(mail.recipients_to), 'cc', to_jsonb(mail.recipients_cc),
			'subject', mail.subject, 'text', left(mail.body, 16000), 'by', coalesce((select nullif(btrim(member.display_name), '') from public.qorpera_profile_members as member
				where member.profile_id = mail.profile_id and member.user_id = mail.member_user_id), (select thread.name from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
				where wake.run_id = mail.run_id and wake.source_kind = 'worker-dispatch' limit 1), mail.from_name),
			'threadId', (select thread.id from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
				where wake.run_id = mail.run_id and wake.source_kind = 'worker-dispatch' limit 1),
			'answers', public.qorpera_letter_answers(mail), 'answerIn', null) as told
		from public.qorpera_company_mail_outbox as mail where mail.id in (select chosen.id from mail as chosen)
		union all
		select asked.created_at, jsonb_build_object('letterId', asked.id, 'state', 'waits', 'at', public.qorpera_thread_time(asked.created_at),
			'to', to_jsonb(public.qorpera_mail_call_recipients(asked.action ->> 'arguments')), 'cc', '[]'::jsonb,
			'subject', coalesce(asked.call #>> '{input,subject}', asked.call ->> 'subject'), 'text', left(coalesce(asked.call #>> '{input,text}', asked.call ->> 'text'), 16000),
			'by', coalesce((select thread.name from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
				where wake.run_id = asked.run_id and wake.source_kind = 'worker-dispatch' limit 1), (select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = asked.profile_id and staff.staff_agent_id = asked.staff_agent_id), ''),
			'threadId', (select thread.id from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
				where wake.run_id = asked.run_id and wake.source_kind = 'worker-dispatch' limit 1),
			'answers', '[]'::jsonb, 'answerIn', case when (asked.approver_scope = 'member' and asked.approver_user_id = auth.uid() or asked.approver_scope = 'owners_admins' and public.qorpera_can_authorize_profile(asked.profile_id))
				and asked.card_session_id is not null and public.qorpera_can_write_session(asked.card_session_id) then asked.card_session_id end)
		from asked
	)
	select coalesce(jsonb_agg(late.told order by late.at desc, late.told ->> 'letterId') filter (where late.place <= 100), '[]'), count(*) into v_letters, v_count
	from (select letter.*, row_number() over (order by letter.at desc, letter.told ->> 'letterId') as place from letter) as late;
	return jsonb_build_object('schema', 'qorpera.letters/v1', 'letters', v_letters, 'more', v_count > 100);
end $$;

revoke all on function public.qorpera_letter_answers(public.qorpera_company_mail_outbox), public.qorpera_read_letters(uuid, uuid, integer) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_letters(uuid, uuid, integer) to authenticated;
comment on function public.qorpera_read_letters(uuid, uuid, integer) is
	'20261001524400: every letter a thread sent, is sending or wants to send, or those of the company in the last hours: to whom, when, the whole text and the answers. Whoever may read the company''s mail may read them. '
	'An answer belongs to the newest letter sent before it. The text is null once the mail itself has been cleared, and the subject too where a letter that waits cannot be read; answerIn is the conversation where this member can answer one that waits.';
