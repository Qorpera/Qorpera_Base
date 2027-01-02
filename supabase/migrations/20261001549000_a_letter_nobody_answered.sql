set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_company_needs(uuid,uuid,timestamptz)') is null then
		raise exception '20261001549000 stands on 20261001523500_company_as_sessions' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_letters_unanswered(uuid,timestamptz)') is not null then
		raise exception '20261001549000_a_letter_nobody_answered is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: a letter from a member or from a mailbox of the company itself is not from outside. Its sender is only claimed, and here that costs at most a line.
create function public.qorpera_mail_sender_is_inside(p_profile_id uuid, p_address text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_profile_members as member join auth.users as account on account.id = member.user_id
			where member.profile_id = p_profile_id and lower(account.email) = lower(btrim(p_address)))
		or exists (select 1 from public.qorpera_company_mailboxes as mailbox cross join public.qorpera_mail_settings as settings
			where mailbox.profile_id = p_profile_id and mailbox.removed_at is null and lower(btrim(p_address)) in (mailbox.local_part || '@' || settings.domain, lower(public.qorpera_google_mailbox_address(mailbox.id))))
$$;

-- WHY: a person who writes from a group address has the headers of a list on every letter, like a newsletter. Where the company has written itself, it is a person.
create function public.qorpera_letter_through_a_list(p_letter public.qorpera_mail_received)
returns boolean language sql stable security definer set search_path = '' as $$
	select not p_letter.automated or coalesce((select coalesce(lower(btrim(split_part(mail.said ->> 'autoSubmitted', ';', 1))), 'no') = 'no' and coalesce(lower(btrim(mail.said ->> 'precedence')), 'list') = 'list'
			and coalesce(mail.said ->> 'listId', mail.said ->> 'precedence') is not null
		from public.qorpera_event_deliveries as delivery cross join lateral (select public.qorpera_mail_json_object(convert_from(delivery.body, 'UTF8')) as said offset 0) as mail
		where delivery.id = p_letter.delivery_id and delivery.body is not null), false)
$$;

-- WHY: no conversation of a mailbox kept in Gmail. A reply written in Gmail itself is not brought in, so the line would stand there after somebody has answered.
create function public.qorpera_letters_unanswered(p_profile_id uuid, p_at timestamptz)
returns table (mail_thread text, delivery_id uuid, who text, subject text, letters integer, since timestamptz) language sql stable security definer set search_path = '' as $$
	select thread.id, (open.newest).delivery_id, coalesce(nullif(btrim((open.newest).from_name), ''), (open.newest).from_address), (open.newest).subject, open.letters, open.since
	from public.qorpera_company_environments as environment
	join public.qorpera_mail_threads as thread on thread.environment_id = environment.id and thread.profile_id = p_profile_id and thread.archived_at is null and thread.trashed_at is null
		and thread.last_at > p_at - interval '14 days' and thread.last_received_at > p_at - interval '14 days'
	join public.qorpera_company_mailboxes as mailbox on mailbox.id = thread.mailbox_id and mailbox.removed_at is null
	cross join lateral (select max(mail.created_at) as at from public.qorpera_company_mail_outbox as mail where mail.thread = thread.id and mail.status not in ('failed', 'cancelled')) as answer
	cross join lateral (select count(*)::integer as letters, min(letter.received_at) as since, (array_agg(letter order by letter.received_at desc, letter.delivery_id))[1] as newest
		from public.qorpera_mail_received as letter where letter.thread_id = thread.id and letter.profile_id = p_profile_id and (answer.at is null or letter.received_at > answer.at)
			and (not letter.automated and letter.unsubscribe is null or answer.at is not null and public.qorpera_letter_through_a_list(letter)) and letter.account is null and letter.from_address is not null
			and not public.qorpera_mail_sender_is_blocked(letter.profile_id, letter.environment_id, letter.from_address) and not public.qorpera_mail_sender_is_inside(p_profile_id, letter.from_address)) as open
	where environment.profile_id = p_profile_id and open.since <= p_at - interval '4 hours'
		and not exists (select 1 from public.qorpera_google_mailboxes as google where google.mailbox_id = mailbox.id and google.removed_at is null)
		and not exists (select 1 from public.qorpera_member_mail_open_sends(p_profile_id, environment.id) as reply where reply.thread = thread.id)
		and not exists (select 1 from public.qorpera_event_wake_deliveries as taken join public.qorpera_wake_occurrences as wake on wake.id = taken.occurrence_id
			where taken.delivery_id = (open.newest).delivery_id and wake.status in ('queued', 'materialized', 'completed'))
	order by open.since desc, thread.id limit 50
$$;
comment on function public.qorpera_letters_unanswered(uuid, timestamptz) is
	'20261001549000: one row for each conversation in which somebody outside has waited four hours for an answer: nobody has written back from the company, no reply waits for a yes, no agent was woken by the newest letter and finished its run, and nobody has archived or thrown it away.';

-- WHY: at the head of the list, because drafts that are older than this and may go live after it look for the texts further down. Test 1558 knows them.
do $do$
declare v_i integer; v_count integer; v_definition text := pg_catalog.pg_get_functiondef('public.qorpera_company_needs(uuid,uuid,timestamptz)'::regprocedure);
	v_patches constant text[][] := array[
	array[E'conversation_id, staff_agent_id, since) as (\n', $patch$conversation_id, staff_agent_id, since) as (
		select 'letter_unanswered', letter.who, letter.subject, letter.letters, null, null, letter.delivery_id, null::uuid, null::uuid, letter.since
		from public.qorpera_letters_unanswered(p_profile_id, p_at) as letter where exists (select 1 from public.qorpera_profile_members as member
			where member.profile_id = p_profile_id and member.user_id = p_user_id and member.role in ('owner', 'admin'))
		union all
$patch$],
	array[$patch$'staffAgentId', need.staff_agent_id, 'since', need.since)$patch$, $patch$'staffAgentId', need.staff_agent_id, 'since', need.since) || case when need.kind = 'letter_unanswered' then jsonb_build_object('sessionId', null,
			'mailThread', (select letter.thread_id from public.qorpera_mail_received as letter where letter.delivery_id = need.session_id)) else '{}'::jsonb end$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]);
		if v_count <> 1 then raise exception '20261001549000: qorpera_company_needs has changed (% places for %)', v_count, v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;

revoke all on function public.qorpera_mail_sender_is_inside(uuid, text), public.qorpera_letter_through_a_list(public.qorpera_mail_received), public.qorpera_letters_unanswered(uuid, timestamptz) from public, anon, authenticated, service_role, qorpera_secret_broker;
