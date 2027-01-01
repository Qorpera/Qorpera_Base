-- A letter of a thread is often sent by somebody else: by the agent whose card held it, or by a member who corrected it. The
-- mail then names their run or nobody's, and only the review behind it knows whose letter it was. A thread that does not hear
-- of it writes to the same person again.

do $$
begin
	if to_regprocedure('public.qorpera_letter_review(public.qorpera_company_mail_outbox)') is null then
		raise exception '20261001538000 stands on 20261001533000_letters_and_who_decided' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is not null then
		raise exception '20261001538000_a_threads_letters is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: the run that used up a thread's review may also write the same person by itself. Each call has a review of its own, and that one tells whose letter it is.
create or replace function public.qorpera_letter_review(p_mail public.qorpera_company_mail_outbox)
returns public.qorpera_action_reviews language sql stable security definer set search_path = '' as $$
	select review from public.qorpera_action_reviews as review
	where review.profile_id = p_mail.profile_id and review.tool_name = 'send_mail' and p_mail.run_id is not null
		and (review.run_id = p_mail.run_id and review.call_id = p_mail.call_id or review.consumed_run_id = p_mail.run_id and review.consumed_at <= p_mail.created_at
			and lower(btrim(public.qorpera_letter_call(review) ->> 'subject')) = lower(btrim(p_mail.subject)) and public.qorpera_mail_call_recipients(review.action ->> 'arguments') @> p_mail.recipients_to)
	order by review.run_id = p_mail.run_id and review.call_id = p_mail.call_id desc, review.consumed_at desc nulls last, review.created_at desc limit 1
$$;

create function public.qorpera_thread_mails(p_thread public.qorpera_threads)
returns table (mail_id uuid, words_by text) language sql stable security definer set search_path = '' as $$
	with run as materialized (
		select ran.run_id from public.qorpera_thread_runs(p_thread) as ran(run_id)
	), review as materialized (
		select asked.* from run join public.qorpera_action_reviews as asked on asked.run_id = run.run_id where asked.tool_name = 'send_mail'
	)
	select mail.id, null::text from run join public.qorpera_company_mail_outbox as mail on mail.run_id = run.run_id
	union
	select mail.id, null from review join public.qorpera_company_mail_outbox as mail on mail.run_id = review.consumed_run_id and review.consumed_run_id <> review.run_id where (public.qorpera_letter_review(mail)).id = review.id
	union
	select correction.mail_id, coalesce(correction.words_by, 'a member') from review join public.qorpera_letter_corrections as correction on correction.review_id = review.id where correction.mail_id is not null
$$;

-- WHY: a letter whose fate nobody knows is listed like one that went out, because that is the one that would be sent twice.
create or replace function public.qorpera_thread_sent_letters(p_thread public.qorpera_threads, p_newest integer)
returns jsonb language sql stable security definer set search_path = '' as $$
	with letter as (
		select mail.created_at as at, mail.recipients_to || mail.recipients_cc as receivers, mail.subject, own.words_by, case when mail.status = 'sent' then 'sent' when public.qorpera_letter_maybe_out(mail) then 'maybe_sent'
				when mail.status in ('failed', 'cancelled') then 'not_sent' else 'on_its_way' end as state
		from public.qorpera_thread_mails(p_thread) as own join public.qorpera_company_mail_outbox as mail on mail.id = own.mail_id
		where mail.status <> 'cancelled' or mail.attempt_count > 0 or own.words_by is not null
		union all
		select review.created_at, public.qorpera_mail_call_recipients(review.action ->> 'arguments'), public.qorpera_thread_letter_subject(review.action ->> 'arguments'), null, case when review.answer is null then 'waits' else 'allowed' end
		from public.qorpera_thread_runs(p_thread) as ran(run_id) join public.qorpera_action_reviews as review on review.run_id = ran.run_id
		where review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is distinct from 'deny' and review.consumed_at is null
	)
	select coalesce(jsonb_agg(jsonb_build_object('at', public.qorpera_thread_time(late.at), 'to', to_jsonb(late.receivers),
		'subject', left(coalesce(nullif(btrim(regexp_replace(late.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200), 'state', late.state)
		|| case when late.words_by is null then '{}'::jsonb else jsonb_build_object('wordsBy', left(late.words_by, 160)) end order by late.at desc), '[]')
	from (select * from letter order by letter.at desc limit p_newest) as late
$$;

-- WHY: an answer counts for the thread whose letter it answers, also when somebody else pressed send.
do $$
declare
	v_old constant text := E'from public.qorpera_thread_runs(p_thread) as ran(run_id) join public.qorpera_company_mail_outbox as mail on mail.run_id = ran.run_id and mail.status <> ''cancelled''';
	v_definition constant text := pg_get_functiondef('public.qorpera_thread_moved(public.qorpera_threads,timestamptz,timestamptz)'::regprocedure);
begin
	if (char_length(v_definition) - char_length(replace(v_definition, v_old, ''))) / char_length(v_old) <> 1 then
		raise exception '20261001538000 does not know qorpera_thread_moved any more'; end if;
	execute replace(v_definition, v_old, E'from public.qorpera_thread_mails(p_thread) as own join public.qorpera_company_mail_outbox as mail on mail.id = own.mail_id and mail.status <> ''cancelled''');
end $$;

revoke all on function public.qorpera_thread_mails(public.qorpera_threads) from public, anon, authenticated, service_role, qorpera_secret_broker;
