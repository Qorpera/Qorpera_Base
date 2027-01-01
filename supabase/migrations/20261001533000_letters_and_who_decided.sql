set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_letters_waiting(uuid)') is null or to_regprocedure('public.qorpera_read_standing_words(uuid)') is null then
		raise exception '20261001533000 needs 20261001525500 and 20261001524600'; end if;
end $$;

create table public.qorpera_letter_settings (
	profile_id uuid primary key references public.qorpera_profiles(id) on delete cascade,
	ask_first boolean not null,
	changed_by uuid,
	changed_at timestamptz not null default clock_timestamp()
);
create table public.qorpera_letter_corrections (
	review_id uuid primary key references public.qorpera_action_reviews(id) on delete cascade,
	mail_id uuid references public.qorpera_company_mail_outbox(id) on delete cascade,
	by_user_id uuid not null,
	words_by text,
	says text not null check (char_length(says) <= 4000),
	at timestamptz not null default clock_timestamp(),
	failure_told_at timestamptz,
	left_at timestamptz,
	retry_id uuid
);
create index qorpera_letter_corrections_mail on public.qorpera_letter_corrections(mail_id);
alter table public.qorpera_letter_settings enable row level security;
alter table public.qorpera_letter_corrections enable row level security;
revoke all on public.qorpera_letter_settings, public.qorpera_letter_corrections from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_letters_ask_first(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select setting.ask_first from public.qorpera_letter_settings as setting where setting.profile_id = p_profile_id), false)
$$;

create function public.qorpera_company_member_name(p_profile_id uuid, p_user_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select nullif(btrim(member.display_name), '') from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = p_user_id
$$;

create function public.qorpera_letters_asked_first(p_profile_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('on', coalesce(setting.ask_first, false), 'by', public.qorpera_company_member_name(p_profile_id, setting.changed_by), 'at', public.qorpera_thread_time(setting.changed_at),
		'mayChange', public.qorpera_can_authorize_profile(p_profile_id))
	from (select) as one left join public.qorpera_letter_settings as setting on setting.profile_id = p_profile_id
$$;

create function public.qorpera_set_letters_ask_first(p_profile_id uuid, p_on boolean)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
begin
	if auth.uid() is null or p_on is null or not public.qorpera_can_authorize_profile(p_profile_id) then
		raise exception 'Only an owner or an admin decides whether every letter is asked about first' using errcode = '42501'; end if;
	insert into public.qorpera_letter_settings(profile_id, ask_first, changed_by) values (p_profile_id, p_on, auth.uid())
	on conflict (profile_id) do update set ask_first = excluded.ask_first, changed_by = excluded.changed_by, changed_at = clock_timestamp()
	where public.qorpera_letter_settings.ask_first <> excluded.ask_first;
	return public.qorpera_letters_asked_first(p_profile_id);
end $$;

create function public.qorpera_letter_received(p_profile_id uuid, p_delivery_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('at', public.qorpera_thread_time(received.received_at), 'from', coalesce(nullif(btrim(received.from_name), ''), received.from_address), 'subject', received.subject,
		'text', case when coalesce(received.account, public.qorpera_mail_account(received.profile_id, received.environment_id, received.delivered_to)) is null and jsonb_typeof(body.message -> 'text') = 'string'
			then left(body.message ->> 'text', 16000) end, 'cut', char_length(body.message ->> 'text') > 16000)
	from public.qorpera_mail_received as received left join public.qorpera_event_deliveries as delivery on delivery.id = received.delivery_id
	cross join lateral (select case when delivery.body is not null then public.qorpera_mail_json_object(convert_from(delivery.body, 'UTF8')) end as message) as body
	where received.profile_id = p_profile_id and received.delivery_id::text = lower(p_delivery_id)
$$;

-- WHY: a letter that waited is sent by a later call of the agent, so its yes stands on the review that call used up and not on one of its own.
create function public.qorpera_letter_review(p_mail public.qorpera_company_mail_outbox)
returns public.qorpera_action_reviews language sql stable security definer set search_path = '' as $$
	select review from public.qorpera_action_reviews as review
	where review.profile_id = p_mail.profile_id and review.tool_name = 'send_mail' and p_mail.run_id is not null
		and (review.run_id = p_mail.run_id and review.call_id = p_mail.call_id or review.consumed_run_id = p_mail.run_id and review.consumed_at <= p_mail.created_at
			and lower(btrim(public.qorpera_letter_call(review) ->> 'subject')) = lower(btrim(p_mail.subject)) and public.qorpera_mail_call_recipients(review.action ->> 'arguments') @> p_mail.recipients_to)
	order by review.consumed_at desc nulls last, review.created_at desc limit 1
$$;

-- WHY: only a letter nobody tried to send, or one the first try got a clear no for, is known to have reached nobody. After a try without an answer a later no says nothing about the earlier one.
create function public.qorpera_letter_maybe_out(p_mail public.qorpera_company_mail_outbox)
returns boolean language sql immutable set search_path = '' as $$
	select p_mail.status in ('failed', 'cancelled') and (p_mail.attempt_count > 1 or p_mail.attempt_count = 1 and coalesce(p_mail.last_error, '') like '%an earlier attempt may have gone out')
$$;

-- WHY: whoever sent it solves it, and once they have left the company an owner or an admin does, so that no customer waits for a letter nobody sees.
create function public.qorpera_failed_letter_waits_for(p_correction public.qorpera_letter_corrections, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_correction.left_at is null and exists (select 1 from public.qorpera_company_mail_outbox as mail join public.qorpera_profile_members as reader on reader.profile_id = mail.profile_id and reader.user_id = p_user_id
		where mail.id = p_correction.mail_id and mail.status in ('failed', 'cancelled') and (reader.user_id = p_correction.by_user_id or reader.role in ('owner', 'admin')
			and not exists (select 1 from public.qorpera_profile_members as sender where sender.profile_id = mail.profile_id and sender.user_id = p_correction.by_user_id)))
$$;

-- WHY: the same row goes out under the same key, which Resend honours for 24 hours, and by Google its own id is looked up first. The tries after a press take two hours, and the outbox gives a row up a day after it was made: 20 hours keep clear of both.
create function public.qorpera_failed_letter_retry(p_mail public.qorpera_company_mail_outbox)
returns text language sql stable set search_path = '' as $$
	select case when p_mail.body is null then 'gone' when not public.qorpera_letter_maybe_out(p_mail) then 'new' when p_mail.created_at > clock_timestamp() - interval '20 hours' then 'same' else 'ask' end
$$;

create function public.qorpera_letter_to_name(p_profile_id uuid, p_to text[])
returns text language sql stable security definer set search_path = '' as $$
	select string_agg(coalesce((select btrim(received.from_name) from public.qorpera_mail_received as received where received.profile_id = p_profile_id and lower(received.from_address) = lower(address.value)
		and nullif(btrim(received.from_name), '') is not null order by received.received_at desc limit 1), address.value), ', ' order by address.place) from unnest(p_to) with ordinality as address(value, place)
$$;

create function public.qorpera_letter_why(p_mail public.qorpera_company_mail_outbox)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_review public.qorpera_action_reviews%rowtype; v_rule text; v_corrects public.qorpera_letter_corrections%rowtype;
begin
	if p_mail.member_user_id is not null then
		select correction.* into v_corrects from public.qorpera_letter_corrections as correction where correction.mail_id = p_mail.id;
		return jsonb_build_object('kind', case when v_corrects.mail_id is null then 'member' else 'corrected' end, 'by', coalesce(v_corrects.words_by, public.qorpera_company_member_name(p_mail.profile_id, p_mail.member_user_id)),
			'at', public.qorpera_thread_time(p_mail.created_at), 'says', null);
	end if;
	v_review := public.qorpera_letter_review(p_mail);
	if v_review.id is null then return jsonb_build_object('kind', 'unknown', 'by', null, 'at', null, 'says', null); end if;
	if v_review.decision = 'ask' then
		return jsonb_build_object('kind', case when v_review.answered_by_user_id is null then 'unknown' else 'yes' end, 'by', public.qorpera_company_member_name(p_mail.profile_id, v_review.answered_by_user_id),
			'at', public.qorpera_thread_time(v_review.answered_at), 'says', null); end if;
	select rule.when_text into v_rule from public.qorpera_review_rules as rule where rule.id = any (v_review.rule_ids) and rule.outcome = 'allow_automatically' order by rule.created_at limit 1;
	return jsonb_build_object('kind', case when v_rule is not null then 'rule' when p_mail.in_reply_to_delivery_id is not null then 'answers'
			when exists (select 1 from public.qorpera_mail_received as received where received.profile_id = p_mail.profile_id and lower(received.from_address) = any (p_mail.recipients_to) and received.received_at < p_mail.created_at) then 'wrote'
			when exists (select 1 from public.qorpera_company_mail_outbox as before where before.profile_id = p_mail.profile_id and before.recipients_to && p_mail.recipients_to and before.created_at < p_mail.created_at and before.status = 'sent') then 'known'
			else 'checked' end, 'by', null, 'at', public.qorpera_thread_time(v_review.created_at), 'says', v_rule);
end $$;

create function public.qorpera_letter_asks(p_review public.qorpera_action_reviews)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_rule text; v_to constant text[] := public.qorpera_mail_call_recipients(p_review.action ->> 'arguments');
begin
	select rule.when_text into v_rule from public.qorpera_review_rules as rule where rule.id = any (p_review.rule_ids) and rule.outcome = 'ask_first' order by rule.created_at limit 1;
	return jsonb_build_object('kind', case
			when exists (select 1 from public.qorpera_letter_settings as setting where setting.profile_id = p_review.profile_id and setting.ask_first and setting.changed_at <= p_review.created_at) then 'every_letter'
			when v_rule is not null then 'asks_rule'
			when not exists (select 1 from public.qorpera_mail_received as received where received.profile_id = p_review.profile_id and lower(received.from_address) = any (v_to) and received.received_at < p_review.created_at)
				and not exists (select 1 from public.qorpera_company_mail_outbox as before where before.profile_id = p_review.profile_id and before.recipients_to && v_to and before.created_at < p_review.created_at and before.status = 'sent') then 'first_letter'
			else 'doubt' end, 'by', null, 'at', null, 'says', coalesce(v_rule, p_review.reason));
end $$;

-- WHY: what a member's own letter cannot carry, an attachment or a hidden copy, would be lost without a word.
create function public.qorpera_letter_may_be_corrected(p_call jsonb)
returns boolean language sql immutable set search_path = '' as $$
	select coalesce(jsonb_typeof(p_call -> 'text') = 'string' and jsonb_typeof(p_call -> 'subject') = 'string' and jsonb_typeof(p_call -> 'from') = 'string'
		and coalesce(p_call -> 'attachments', 'null') in ('null', '[]') and coalesce(p_call -> 'bcc', 'null') in ('null', '[]'), false)
$$;

create or replace function public.qorpera_read_letters(p_profile_id uuid, p_thread_id uuid default null, p_hours integer default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype; v_since timestamptz; v_letters jsonb; v_count integer;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null or public.qorpera_member_role(p_profile_id) is null then
		raise exception 'Company mail is unavailable' using errcode = '42501'; end if;
	if (p_thread_id is null) = (p_hours is null) or p_hours not between 1 and 720 then
		raise exception 'Letters are read for one thread, or for the last 1 to 720 hours' using errcode = '22023'; end if;
	if p_thread_id is not null then
		select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id and thread.profile_id = p_profile_id;
		if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	else v_since := clock_timestamp() - make_interval(hours => p_hours); end if;
	with run as materialized (
		select ran.run_id from public.qorpera_thread_runs(v_thread) as ran(run_id) where p_thread_id is not null
	), mail as materialized (
		select sent.*, correction.review_id, correction.words_by, public.qorpera_failed_letter_waits_for(correction, auth.uid()) as mine from public.qorpera_company_mail_outbox as sent left join public.qorpera_letter_corrections as correction on correction.mail_id = sent.id
		where sent.profile_id = p_profile_id and (sent.status <> 'cancelled' or sent.attempt_count > 0 or correction.review_id is not null)
			and case when p_thread_id is not null then sent.run_id in (select run.run_id from run)
					or exists (select 1 from public.qorpera_action_reviews as review where review.id = correction.review_id and review.run_id in (select run.run_id from run))
				else coalesce(sent.settled_at, sent.created_at) > v_since and sent.created_at > v_since - interval '7 days' or correction.review_id is not null and public.qorpera_failed_letter_waits_for(correction, auth.uid()) end
		order by coalesce(public.qorpera_failed_letter_waits_for(correction, auth.uid()), false) desc, sent.created_at desc limit 101
	), asked as materialized (
		select review as itself, public.qorpera_letter_call(review) as call from public.qorpera_action_reviews as review
		where review.profile_id = p_profile_id and review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is null and review.consumed_at is null
			and jsonb_typeof(review.action -> 'arguments') = 'string' and (p_thread_id is null or review.run_id in (select run.run_id from run))
		order by review.created_at desc limit 50
	), letter as (
		select mail.created_at as at, jsonb_build_object('letterId', mail.id, 'state', case mail.status when 'sent' then 'sent' when 'failed' then 'failed' when 'cancelled' then 'failed' else 'sending' end,
			'at', public.qorpera_thread_time(case when mail.status = 'sent' then coalesce(mail.settled_at, mail.created_at) else mail.created_at end), 'to', to_jsonb(mail.recipients_to), 'cc', to_jsonb(mail.recipients_cc),
			'bcc', '[]'::jsonb, 'subject', mail.subject, 'text', mail.body, 'cut', false, 'by', coalesce(mail.words_by, public.qorpera_company_member_name(mail.profile_id, mail.member_user_id), writer.name, mail.from_name),
			'sentBy', case when mail.words_by is distinct from public.qorpera_company_member_name(mail.profile_id, mail.member_user_id) and mail.words_by is not null then public.qorpera_company_member_name(mail.profile_id, mail.member_user_id) end, 'threadId', writer.id,
			'why', public.qorpera_letter_why(whole.itself), 'answersTo', public.qorpera_letter_received(mail.profile_id, coalesce(mail.in_reply_to_delivery_id::text, (select public.qorpera_letter_call(review) ->> 'inReplyTo' from public.qorpera_action_reviews as review where review.id = mail.review_id))),
			'mayCorrect', false, 'maybeSent', public.qorpera_letter_maybe_out(whole.itself), 'retry', case when mail.mine then public.qorpera_failed_letter_retry(whole.itself) end,
			'answers', public.qorpera_letter_answers(whole.itself), 'answerIn', null) as told
		from mail join lateral (select item as itself from public.qorpera_company_mail_outbox as item where item.id = mail.id) as whole on true
		left join lateral (select thread.id, thread.name from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
			where wake.source_kind = 'worker-dispatch' and wake.run_id = coalesce(mail.run_id, (select review.run_id from public.qorpera_action_reviews as review where review.id = mail.review_id)) limit 1) as writer on true
		union all
		select (asked.itself).created_at, jsonb_build_object('letterId', (asked.itself).id, 'state', 'waits', 'at', public.qorpera_thread_time((asked.itself).created_at),
			'to', public.qorpera_letter_addresses(asked.call, 'to'), 'cc', public.qorpera_letter_addresses(asked.call, 'cc'), 'bcc', public.qorpera_letter_addresses(asked.call, 'bcc'), 'subject', asked.call ->> 'subject', 'text', asked.call ->> 'text', 'cut', false,
			'by', coalesce(writer.name, (select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = p_profile_id and staff.staff_agent_id = (asked.itself).staff_agent_id), ''), 'threadId', writer.id,
			'why', public.qorpera_letter_asks(asked.itself), 'answersTo', public.qorpera_letter_received(p_profile_id, asked.call ->> 'inReplyTo'),
			'mayCorrect', may.answer and public.qorpera_letter_may_be_corrected(asked.call), 'maybeSent', false, 'retry', null, 'sentBy', null,
			'answers', '[]'::jsonb, 'answerIn', case when may.answer then (asked.itself).card_session_id end)
		from asked left join lateral (select thread.id, thread.name from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
			where wake.source_kind = 'worker-dispatch' and wake.run_id = (asked.itself).run_id limit 1) as writer on true
		cross join lateral (select public.qorpera_letter_may_answer(asked.itself) as answer) as may
	)
	select coalesce(jsonb_agg(late.told order by late.first desc, late.at desc, late.told ->> 'letterId') filter (where late.place <= 100), '[]'), count(*) into v_letters, v_count
	from (select letter.*, asks.first, row_number() over (order by asks.first desc, letter.at desc, letter.told ->> 'letterId') as place from letter
		cross join lateral (select letter.told ->> 'state' = 'waits' or letter.told ->> 'retry' is not null as first) as asks) as late;
	return jsonb_build_object('schema', 'qorpera.letters/v1', 'letters', v_letters, 'more', v_count > 100, 'askFirst', public.qorpera_letters_asked_first(p_profile_id));
end $$;

create function public.qorpera_letter_mail(p_review public.qorpera_action_reviews, p_send_id uuid, p_subject text, p_text text)
returns uuid language sql security definer set search_path = '' as $$
	select (public.qorpera_send_member_mail(run.environment_id, jsonb_strip_nulls(jsonb_build_object('sendId', p_send_id, 'from', letter.call -> 'from', 'to', letter.call -> 'to', 'cc', letter.call -> 'cc', 'subject', p_subject, 'text', p_text,
		'replyTo', case when letter.call ->> 'inReplyTo' is not null then jsonb_build_object('kind', 'received', 'id', letter.call ->> 'inReplyTo') end))) ->> 'mailId')::uuid
	from public.qorpera_execution_runs as run cross join lateral (select public.qorpera_letter_call(p_review) as call) as letter where run.id = p_review.run_id
$$;

-- WHY: an agent without a thread reads the conversation its card stood in, so the line stands there and starts nothing.
create function public.qorpera_letter_tells(p_review public.qorpera_action_reviews, p_user_id uuid, p_says text, p_wakes boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread uuid; v_input uuid;
begin
	select thread.id into v_thread from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
	where wake.source_kind = 'worker-dispatch' and wake.run_id = p_review.run_id and thread.state <> 'ended' limit 1;
	if v_thread is not null then
		perform public.qorpera_threads_held(p_review.profile_id, v_thread);
		perform public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', p_user_id,
			'from_name', left(coalesce(public.qorpera_company_member_name(p_review.profile_id, p_user_id), 'A member'), 160), 'word', true, 'wakes', p_wakes, 'says', p_says));
	elsif p_review.card_session_id is not null then
		insert into public.qorpera_session_inputs(session_id, client_input_id, kind, author_user_id, body, completed_at)
		select session.id, extensions.gen_random_uuid(), 'user_message', p_user_id, jsonb_build_object('text', p_says), clock_timestamp() from public.qorpera_shared_sessions as session where session.id = p_review.card_session_id and session.status = 'open'
		returning id into v_input;
		if v_input is not null then perform public.qorpera_append_admitted_input_events(p_review.card_session_id, array[v_input]); end if;
	end if;
end $$;

create function public.qorpera_send_letter_corrected(p_review_id uuid, p_client_input_id uuid, p_subject text, p_text text, p_sponsor_binding_id uuid default null, p_sponsor_version bigint default null)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_review public.qorpera_action_reviews%rowtype; v_call jsonb; v_done public.qorpera_letter_corrections%rowtype; v_says text;
begin
	select review.* into v_review from public.qorpera_action_reviews as review where review.id = p_review_id and review.tool_name = 'send_mail' and review.decision = 'ask';
	if auth.uid() is null or not found or public.qorpera_member_role(v_review.profile_id) is null then raise exception 'There is no such letter' using errcode = 'P0002'; end if;
	v_call := public.qorpera_letter_call(v_review);
	if not public.qorpera_letter_may_be_corrected(v_call) then raise exception 'This letter holds something a letter of your own cannot carry' using errcode = '0A000'; end if;
	v_says := 'I changed your letter to ' || array_to_string(array(select jsonb_array_elements_text(v_call -> 'to')), ', ') || ' and am sending it myself. Do not send yours. These are my words: ' || btrim(p_subject) || E'\n\n' || p_text;
	if char_length(v_says) > 4000 then v_says := left(v_says, 3900) || E'\n\n[It goes on. All of it stands in the mailbox.]'; end if;
	insert into public.qorpera_letter_corrections(review_id, by_user_id, words_by, says) values (p_review_id, auth.uid(), public.qorpera_company_member_name(v_review.profile_id, auth.uid()), v_says) on conflict (review_id) do nothing;
	if not found then
		select correction.* into v_done from public.qorpera_letter_corrections as correction where correction.review_id = p_review_id;
		if v_done.by_user_id <> auth.uid() then raise exception 'Somebody else has corrected this letter and sent it' using errcode = '55000'; end if;
		return jsonb_build_object('mailId', v_done.mail_id);
	end if;
	perform public.qorpera_answer_action_review(p_review_id, p_client_input_id, 'deny', null, p_sponsor_binding_id, p_sponsor_version);
	update public.qorpera_letter_corrections set mail_id = public.qorpera_letter_mail(v_review, p_client_input_id, p_subject, p_text) where review_id = p_review_id returning * into v_done;
	if exists (select 1 from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id where wake.source_kind = 'worker-dispatch' and wake.run_id = v_review.run_id) then
		perform public.qorpera_letter_tells(v_review, auth.uid(), v_says, true); end if;
	return jsonb_build_object('mailId', v_done.mail_id);
end $$;

create function public.qorpera_answer_failed_letter(p_mail_id uuid, p_client_input_id uuid, p_again boolean, p_sure boolean default false)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_correction public.qorpera_letter_corrections%rowtype; v_mail public.qorpera_company_mail_outbox%rowtype; v_review public.qorpera_action_reviews%rowtype; v_to text; v_maybe boolean; v_retry text;
begin
	select mail.* into v_mail from public.qorpera_company_mail_outbox as mail where mail.id = p_mail_id;
	if auth.uid() is null or not found or p_again is null or p_client_input_id is null or public.qorpera_member_role(v_mail.profile_id) is null then raise exception 'There is no such letter' using errcode = 'P0002'; end if;
	select correction.* into v_correction from public.qorpera_letter_corrections as correction where correction.retry_id = p_client_input_id and correction.by_user_id = auth.uid();
	if found then return jsonb_build_object('mailId', v_correction.mail_id); end if;
	select correction.* into v_correction from public.qorpera_letter_corrections as correction where correction.mail_id = p_mail_id for update;
	if not found or not public.qorpera_failed_letter_waits_for(v_correction, auth.uid()) then raise exception 'This letter does not wait for you' using errcode = '55000'; end if;
	if not public.qorpera_can_write_profile(v_mail.profile_id) then raise exception 'Only a member who can write in the company sends its email' using errcode = '42501'; end if;
	select review.* into strict v_review from public.qorpera_action_reviews as review where review.id = v_correction.review_id;
	select mail.* into strict v_mail from public.qorpera_company_mail_outbox as mail where mail.id = p_mail_id for update;
	v_to := array_to_string(v_mail.recipients_to, ', '); v_maybe := public.qorpera_letter_maybe_out(v_mail); v_retry := public.qorpera_failed_letter_retry(v_mail);
	if not p_again then
		update public.qorpera_letter_corrections set left_at = clock_timestamp(), by_user_id = auth.uid(), retry_id = p_client_input_id where review_id = v_correction.review_id;
		perform public.qorpera_letter_tells(v_review, auth.uid(), case when v_maybe then 'Nobody knows whether my letter to ' || v_to || ' reached them, and I leave it at that. Do not tell anybody that they have heard from us, or that they have not.'
			else 'My letter to ' || v_to || ' did not reach them, and I leave it at that. They have heard nothing from us.' end, true);
		return jsonb_build_object('mailId', p_mail_id);
	end if;
	if v_retry = 'gone' then raise exception 'The words of this letter are no longer kept' using errcode = '55000', detail = 'gone'; end if;
	if v_retry = 'ask' and p_sure is not true then raise exception 'This letter may have reached them' using errcode = '55000', detail = 'ask'; end if;
	if v_retry = 'same' then
		if not exists (select 1 from public.qorpera_company_mailboxes as mailbox join public.qorpera_event_hooks as hook on hook.id = mailbox.hook_id where mailbox.id = v_mail.mailbox_id and mailbox.removed_at is null and hook.status = 'active') then
			raise exception 'The mailbox is paused or removed' using errcode = '0A000'; end if;
		update public.qorpera_company_mail_outbox set status = 'retrying', attempt_count = 1, next_attempt_at = clock_timestamp(), settled_at = null, lease_id = null, lease_expires_at = null where id = p_mail_id;
	end if;
	update public.qorpera_letter_corrections set mail_id = case when v_retry = 'same' then p_mail_id else public.qorpera_letter_mail(v_review, p_client_input_id, v_mail.subject, v_mail.body) end,
		by_user_id = auth.uid(), failure_told_at = null, retry_id = p_client_input_id where review_id = v_correction.review_id returning * into v_correction;
	perform public.qorpera_letter_tells(v_review, auth.uid(), 'I am sending my letter to ' || v_to || ' once more. Do not send yours.', false);
	return jsonb_build_object('mailId', v_correction.mail_id);
end $$;

create function public.qorpera_letters_pass(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_failed record;
begin
	for v_failed in select correction.review_id, correction.by_user_id, review as itself, mail.recipients_to, public.qorpera_letter_maybe_out(mail) as maybe from public.qorpera_letter_corrections as correction join public.qorpera_company_mail_outbox as mail on mail.id = correction.mail_id
		join public.qorpera_action_reviews as review on review.id = correction.review_id where mail.status in ('failed', 'cancelled') and correction.failure_told_at is null and correction.left_at is null and mail.settled_at > p_at - interval '7 days' order by mail.settled_at limit 20 loop
		begin
			update public.qorpera_letter_corrections set failure_told_at = p_at where review_id = v_failed.review_id;
			perform public.qorpera_letter_tells(v_failed.itself, v_failed.by_user_id, case
				when v_failed.maybe then 'My letter to ' || array_to_string(v_failed.recipients_to, ', ') || ' may have reached them or not: no answer came back when it was sent. Do not write to them yourself, and do not tell anybody that they have heard from us, or that they have not. It waits for a member to decide.'
				else 'My letter to ' || array_to_string(v_failed.recipients_to, ', ') || ' did not go out, so they have heard nothing from us. Do not write to them yourself: it waits for a member to send it again or to leave it.' end, true);
		exception when others then raise warning 'Nobody was told that letter % failed: % (%)', v_failed.review_id, sqlerrm, sqlstate;
		end;
	end loop;
end $$;

alter table public.qorpera_surface_changes add column refused_by_user_id uuid, add column dropped_by_user_id uuid, add column dropped_with text check (dropped_with in ('agent', 'thing'));

create function public.qorpera_change_decided(p_change public.qorpera_surface_changes)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when p_change.status in ('staged', 'conflicted') then null
		when p_change.status = 'discarded' then jsonb_build_object('how', case when p_change.refused_by_user_id is null then 'dropped' else 'no' end, 'byUserId', coalesce(p_change.refused_by_user_id, p_change.dropped_by_user_id),
			'at', public.qorpera_thread_time(p_change.resolved_at), 'with', p_change.dropped_with)
		when public.qorpera_change_has_a_yes(p_change) then jsonb_build_object('how', 'yes', 'byUserId', coalesce(p_change.approved_by_user_id, chosen.by_user_id), 'at', public.qorpera_thread_time(coalesce(pressed.at, p_change.resolved_at)))
		else jsonb_build_object('how', 'nobody', 'byUserId', null, 'at', null) end
	from (select) as one
	left join lateral (select min(job.created_at) as at from public.qorpera_surface_jobs as job where job.surface_id = p_change.surface_id and job.kind = 'land_change'
		and (job.payload -> 'changeIds' ? p_change.id::text or job.payload ->> 'changeId' = p_change.id::text)) as pressed on true
	left join lateral (select job.requested_by_user_id as by_user_id from public.qorpera_surface_jobs as job where job.surface_id = p_change.surface_id and job.kind = 'land_change'
		and (job.payload -> 'changeIds' ? p_change.id::text or job.payload ->> 'changeId' = p_change.id::text) order by job.created_at limit 1) as chosen on true
$$;
create or replace function public.qorpera_hand_in_answered(p_change_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when decided.told ->> 'how' in ('yes', 'no') then jsonb_build_object('yes', decided.told ->> 'how' = 'yes', 'byUserId', decided.told -> 'byUserId', 'at', decided.told -> 'at') end
	from public.qorpera_surface_changes as change cross join lateral (select public.qorpera_change_decided(change) as told) as decided where change.id = p_change_id
$$;

create function public.qorpera_surface_published_at(p_surface_id uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select max(job.completed_at) from public.qorpera_surface_jobs as job where job.surface_id = p_surface_id and job.kind = 'publish_surface' and job.status = 'completed' and job.payload ->> 'reason' is distinct from 'runtime_config_changed'
$$;

create function public.qorpera_read_thing_history(p_surface_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype;
begin
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = p_surface_id;
	if not found then raise exception 'There is no such thing' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id, false);
	return jsonb_build_object('schema', 'qorpera.thing-history/v1', 'publishedAt', public.qorpera_thread_time(public.qorpera_surface_published_at(p_surface_id)), 'pieces', (
		select coalesce(jsonb_agg(piece.told order by piece.at desc, piece.seq desc), '[]') from (
			select used.at, change.seq, jsonb_build_object('changeId', change.id, 'sessionId', change.session_id, 'title', public.qorpera_one_line(change.title, 160), 'liveAt', public.qorpera_thread_time(used.at),
				'gone', case when public.qorpera_change_undone(change) then jsonb_build_object('at', case when change.status = 'reverted' then public.qorpera_thread_time(change.resolved_at) end, 'byUserId', job.requested_by_user_id) end,
				'decided', public.qorpera_change_decided(change)) as told
			from public.qorpera_surface_changes as change cross join lateral (select coalesce(change.published_at, case when v_surface.archetype <> 'live_build' then change.resolved_at end) as at) as used
			left join lateral (select asked.requested_by_user_id from public.qorpera_surface_jobs as asked where asked.surface_id = change.surface_id and asked.kind = 'undo_change' and asked.status = 'completed'
				and asked.payload ->> 'changeId' = change.id::text order by asked.created_at desc limit 1) as job on true
			where change.surface_id = p_surface_id and used.at is not null and change.status in ('merged', 'reverted') order by used.at desc, change.seq desc limit 50) as piece));
end $$;

create or replace function public.qorpera_thread_standing_heard(p_word public.qorpera_thread_standing_words)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('heard', count(*) filter (where reached.heard), 'of', count(*), 'threads', coalesce(jsonb_agg(jsonb_build_object('threadId', reached.id, 'name', reached.name, 'heard', reached.heard) order by reached.number), '[]'))
	from (select thread.id, thread.name, thread.number, case when line.seq is not null then line.seq <= thread.heard_to else exists (select 1 from public.qorpera_thread_rounds as round
				where round.thread_id = thread.id and round.began and round.asked_at >= p_word.said_at) end as heard
		from public.qorpera_threads as thread left join lateral (select case when p_word.taken_back_at is null then min(entry.seq) else max(entry.seq) end as seq
			from public.qorpera_thread_entries as entry where entry.standing_word_id = p_word.id and entry.thread_id = thread.id) as line on true
		where thread.profile_id = p_word.profile_id and thread.state <> 'ended') as reached
$$;

create function public.qorpera_correct_standing_word(p_word_id uuid, p_client_id uuid, p_says text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_profile uuid; v_said jsonb;
begin
	select word.profile_id into v_profile from public.qorpera_thread_standing_words as word where word.id = p_word_id;
	if not found then raise exception 'There is no such word' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_profile, true);
	perform public.qorpera_threads_held(v_profile, null);
	if not exists (select 1 from public.qorpera_thread_standing_words as word where word.profile_id = v_profile and word.client_id = p_client_id)
		and exists (select 1 from public.qorpera_thread_standing_words as word where word.id = p_word_id and word.taken_back_at is not null) then
		raise exception 'That does not hold any more' using errcode = '55000'; end if;
	perform public.qorpera_take_back_standing_word(p_word_id);
	v_said := public.qorpera_say_to_threads(v_profile, p_client_id, p_says);
	return v_said;
end $$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_record_action_review(jsonb,jsonb)', $patch$	if v_retry then v_decision := 'ask'; end if;
$patch$, $patch$	if v_retry then v_decision := 'ask'; end if;
	if v_decision = 'allow' and p_review ->> 'tool' = 'send_mail' and public.qorpera_letters_ask_first(v_run.profile_id) then v_decision := 'ask'; end if;
$patch$],
	array['public.qorpera_record_action_review(jsonb,jsonb)', $patch$			or v_run.requested_by_user_id is null then
$patch$, $patch$			or v_run.requested_by_user_id is null or p_review ->> 'tool' = 'send_mail' and public.qorpera_letters_ask_first(v_run.profile_id) then
$patch$],
	array['public.qorpera_company_needs(uuid,uuid,timestamptz)', $patch$			(card.told ->> 'count')::integer, null, null, null::uuid, (card.told ->> 'sessionId')::uuid,
			(card.told ->> 'staffAgentId')::uuid, (card.told ->> 'latestAt')::timestamptz
		from jsonb_array_elements(public.qorpera_list_member_waiting_work(p_profile_id) -> 'agents') as card(told)
$patch$, $patch$			(card.told ->> 'count')::integer - letters.waiting, null, null, null::uuid, (card.told ->> 'sessionId')::uuid,
			(card.told ->> 'staffAgentId')::uuid, (card.told ->> 'latestAt')::timestamptz
		from jsonb_array_elements(public.qorpera_list_member_waiting_work(p_profile_id) -> 'agents') as card(told)
		cross join lateral (select case when card.told ->> 'kind' = 'approval' then count(*)::integer else 0 end as waiting from public.qorpera_letters_waiting(p_profile_id) as letter
			where p_user_id = auth.uid() and letter.card_session_id = (card.told ->> 'sessionId')::uuid) as letters
		where (card.told ->> 'count')::integer > letters.waiting
		union all
		select 'letter', public.qorpera_letter_call(letter) ->> 'subject', public.qorpera_letter_to_name(p_profile_id, public.qorpera_mail_call_recipients(letter.action ->> 'arguments')), 1, null, null, letter.id, letter.card_session_id, letter.staff_agent_id, letter.created_at
		from public.qorpera_letters_waiting(p_profile_id) as letter where p_user_id = auth.uid()
		union all
		select case when public.qorpera_letter_maybe_out(mail) then 'letter_unsure' else 'letter_failed' end, mail.subject, public.qorpera_letter_to_name(p_profile_id, mail.recipients_to), 1, null, null, mail.id, null, null, mail.settled_at
		from public.qorpera_letter_corrections as correction join public.qorpera_company_mail_outbox as mail on mail.id = correction.mail_id
		where mail.profile_id = p_profile_id and mail.status in ('failed', 'cancelled') and public.qorpera_failed_letter_waits_for(correction, p_user_id)
$patch$],
	array['public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)', $patch$'answer', jsonb_build_object('answer', p_answer));$patch$,
		$patch$'answer', jsonb_build_object('answer', p_answer) || coalesce((select jsonb_build_object('note', correction.says) from public.qorpera_letter_corrections as correction where correction.review_id = p_review_id and p_answer = 'deny'), '{}'));$patch$],
	array['public.qorpera_await_action_review(jsonb,uuid,boolean,boolean)', $patch$'reviewId', v_review.id, 'state', v_state,$patch$,
		$patch$'reviewId', v_review.id, 'state', v_state, 'says', (select correction.says from public.qorpera_letter_corrections as correction where correction.review_id = v_review.id),$patch$],
	array['public.qorpera_surface_claim_due_automations(integer)', E'\tperform public.qorpera_threads_pass(v_now);\n', E'\tperform public.qorpera_letters_pass(v_now);\n\tperform public.qorpera_threads_pass(v_now);\n'],
	array['public.qorpera_thread_drops(public.qorpera_thread_hand_ins,text)', $patch$set status = 'discarded', resolved_at$patch$, $patch$set status = 'discarded', dropped_by_user_id = auth.uid(), dropped_with = 'agent', resolved_at$patch$],
	array['public.qorpera_surface_remove(uuid,boolean)', E'update public.qorpera_surface_changes\n\tset status = ''discarded'',',
		E'update public.qorpera_surface_changes\n\tset status = ''discarded'', dropped_by_user_id = auth.uid(), dropped_with = ''thing'','],
	array['public.qorpera_discard_surface_session(uuid,text,text)', E'update public.qorpera_surface_changes\n\t\tset status = ''discarded'',',
		E'update public.qorpera_surface_changes\n\t\tset status = ''discarded'', refused_by_user_id = auth.uid(),'],
	array['public.qorpera_discard_surface_change(uuid,text,text)', E'update public.qorpera_surface_changes\n\tset status = ''discarded'',',
		E'update public.qorpera_surface_changes\n\tset status = ''discarded'', refused_by_user_id = auth.uid(),'],
	array['public.qorpera_discard_exploration(uuid,text,text)', E'update public.qorpera_surface_changes\n\t\tset status = ''discarded'',',
		E'update public.qorpera_surface_changes\n\t\tset status = ''discarded'', refused_by_user_id = auth.uid(),'],
	array['public.qorpera_discard_surface_option_group(uuid,text,text,text)', E'update public.qorpera_surface_changes ch\n\t\tset status = ''discarded'',',
		E'update public.qorpera_surface_changes ch\n\t\tset status = ''discarded'', refused_by_user_id = auth.uid(),'],
	array['public.qorpera_choose_exploration(uuid,uuid)', $patch$discarded_by_exploration = true,$patch$, $patch$discarded_by_exploration = true, refused_by_user_id = auth.uid(),$patch$],
	array['public.qorpera_company_needs(uuid,uuid,timestamptz)', 'agreement.outside_name, 1, null, null, null, null, null, agreement.opened_at', 'agreement.outside_name, 1, null, null, agreement.id, null, null, agreement.opened_at'],
	array['public.qorpera_company_made(uuid,timestamptz)', $patch$(select max(change.published_at) from public.qorpera_surface_changes as change where change.surface_id = item.id) as published_at,$patch$,
		$patch$(select max(change.published_at) from public.qorpera_surface_changes as change where change.surface_id = item.id and change.status = 'merged' and not public.qorpera_change_undone(change)) as published_at,
			(select public.qorpera_change_decided(change) from public.qorpera_surface_changes as change where change.surface_id = item.id and change.status = 'merged' and not public.qorpera_change_undone(change)
				order by change.published_at desc nulls last, change.seq desc limit 1) as decided,$patch$],
	array['public.qorpera_company_made(uuid,timestamptz)', $patch$			'waiting', surface.waiting, 'tried', surface.tried,
$patch$, $patch$			'publishedAt', coalesce(public.qorpera_surface_published_at(surface.id), site.published_at), 'decided', surface.decided, 'waiting', surface.waiting, 'tried', surface.tried,
$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$change.resolved_at as yes_at$patch$, $patch$change.resolved_at as yes_at, public.qorpera_change_decided(change) as decided$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$			'withoutYes', count(*) filter (where not out.said_yes), 'yours',$patch$,
		$patch$			'pieces', jsonb_path_query_array(jsonb_agg(jsonb_build_object('title', public.qorpera_one_line(out.title, 200), 'at', public.qorpera_thread_time(out.published_at), 'decided', out.decided, 'undone', out.undone)
				order by out.published_at desc, out.seq desc), '$[0 to 9]'),
			'withoutYes', count(*) filter (where not out.said_yes), 'yours',$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$'mailsWait', (select count(*)::integer from$patch$, $patch$'lettersOpen', true, 'mailsWait', (select count(*)::integer from$patch$],
	array['public.qorpera_read_session_page(uuid)', $patch$				'yes', change.status in ('merging', 'merged') and public.qorpera_change_has_a_yes(change),$patch$,
		$patch$				'decided', public.qorpera_change_decided(change), 'yes', change.status in ('merging', 'merged') and public.qorpera_change_has_a_yes(change),$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001533000: % has changed (% places): %', v_patches[v_i][1], v_count, left(v_patches[v_i][2], 90); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace
		and procedure.proname in ('qorpera_letters_ask_first', 'qorpera_company_member_name', 'qorpera_letters_asked_first', 'qorpera_set_letters_ask_first', 'qorpera_letter_received', 'qorpera_letter_may_be_corrected',
			'qorpera_letter_review', 'qorpera_letter_why', 'qorpera_letter_asks', 'qorpera_send_letter_corrected', 'qorpera_letter_maybe_out', 'qorpera_failed_letter_waits_for', 'qorpera_failed_letter_retry', 'qorpera_letter_to_name', 'qorpera_letter_mail', 'qorpera_letter_tells', 'qorpera_answer_failed_letter', 'qorpera_letters_pass', 'qorpera_change_decided', 'qorpera_surface_published_at', 'qorpera_read_thing_history', 'qorpera_correct_standing_word') loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
		if v_name::text ~ '^(qorpera_|public\.qorpera_)(set_letters_ask_first|send_letter_corrected|answer_failed_letter|read_thing_history|correct_standing_word)\(' then execute format('grant execute on function %s to authenticated', v_name); end if;
	end loop;
end $$;
