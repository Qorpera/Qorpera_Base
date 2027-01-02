do $$
begin
	if to_regprocedure('public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)') is null then
		raise exception '20261001541000 stands on 20261001540000_a_threads_question_gets_its_card' using errcode = '55000'; end if;
	if to_regclass('public.qorpera_thread_letters_told') is not null then
		raise exception '20261001541000_two_letters_to_one_person is already applied' using errcode = '55000'; end if;
end $$;

create table public.qorpera_thread_letters_told (
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	address text not null check (char_length(address) between 3 and 320),
	told_at timestamptz not null,
	primary key (thread_id, address)
);
comment on table public.qorpera_thread_letters_told is
	'When a thread was last told that somebody else here has written to an address. Its sentence that it knows counts only after that.';
alter table public.qorpera_thread_letters_told enable row level security;
revoke all on public.qorpera_thread_letters_told from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_action_reviews add column others_told_to timestamptz;
comment on column public.qorpera_action_reviews.others_told_to is 'Up to when the thread that wrote a waiting letter has been told what others here wrote to its receivers.';
create table public.qorpera_letter_others_shown (
	review_id uuid not null references public.qorpera_action_reviews(id) on delete cascade,
	user_id uuid not null references auth.users(id) on delete cascade,
	shown_to timestamptz not null,
	primary key (review_id, user_id)
);
comment on table public.qorpera_letter_others_shown is
	'Up to when a member has seen what others here wrote to the receivers of a thread''s waiting letter. A yes of theirs waits once for what is newer. Several may answer a card, and each has seen only what was shown to them.';
alter table public.qorpera_letter_others_shown enable row level security;
revoke all on public.qorpera_letter_others_shown from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_letter_thread(p_mail public.qorpera_company_mail_outbox)
returns uuid language sql stable security definer set search_path = '' as $$
	select thread.id from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
	where wake.source_kind = 'worker-dispatch' and wake.run_id = coalesce((select review.run_id from public.qorpera_letter_corrections as correction join public.qorpera_action_reviews as review on review.id = correction.review_id where correction.mail_id = p_mail.id limit 1),
		(public.qorpera_letter_review(p_mail)).run_id, p_mail.run_id) limit 1
$$;

-- WHY: only what leaves from a mailbox of the company is here. What a member sends from a mailbox of their own is nobody else's business.
create function public.qorpera_letters_to(p_profile_id uuid, p_address text, p_since timestamptz, p_all_waiting boolean)
returns table (at timestamptz, thread_id uuid, by_name text, subject text, says text, state text) language sql stable security definer set search_path = '' as $$
	select mail.created_at, writer.id, coalesce(public.qorpera_company_member_name(mail.profile_id, mail.member_user_id), writer.name,
			(select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = mail.profile_id and staff.staff_agent_id = mail.staff_agent_id), mail.from_name),
		mail.subject, mail.body, case when mail.status = 'sent' then 'sent' when mail.status in ('failed', 'cancelled') then 'maybe_sent' else 'on_its_way' end
	from public.qorpera_company_mail_outbox as mail left join public.qorpera_threads as writer on writer.id = public.qorpera_letter_thread(mail)
	where mail.profile_id = p_profile_id and mail.created_at > p_since and exists (select 1 from unnest(mail.recipients_to || mail.recipients_cc) as receiver(address) where lower(receiver.address) = p_address)
		and (mail.status not in ('failed', 'cancelled') or public.qorpera_letter_maybe_out(mail))
	union all
	select review.created_at, writer.id, coalesce(writer.name, (select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = review.profile_id and staff.staff_agent_id = review.staff_agent_id), 'An agent'),
		public.qorpera_letter_call(review) ->> 'subject', public.qorpera_letter_call(review) ->> 'text', case when review.answer is null then 'waits' else 'allowed' end
	from public.qorpera_action_reviews as review left join public.qorpera_threads as writer on writer.id = (select thread.id from public.qorpera_wake_occurrences as wake join public.qorpera_threads as thread on thread.worker_id = wake.source_id
		where wake.source_kind = 'worker-dispatch' and wake.run_id = review.run_id limit 1)
	where review.profile_id = p_profile_id and review.tool_name = 'send_mail' and review.decision = 'ask' and review.consumed_at is null and review.card_session_id is not null and (p_all_waiting or review.created_at > p_since)
		and (review.answer is null or review.answer <> 'deny' and review.answered_at > clock_timestamp() - interval '48 hours')
		and exists (select 1 from unnest(public.qorpera_mail_call_recipients(review.action ->> 'arguments')) as receiver(address) where lower(receiver.address) = p_address)
$$;

create function public.qorpera_letter_others(p_review public.qorpera_action_reviews)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('by', left(other.by_name, 160), 'at', public.qorpera_thread_time(other.at), 'to', other.address, 'subject', left(coalesce(nullif(btrim(regexp_replace(other.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200),
		'says', left(coalesce(other.says, ''), 600), 'state', other.state) order by other.at desc), '[]')
	from (select listed.address, every.* from public.qorpera_threads as thread cross join lateral (select distinct lower(receiver.address) as address from unnest(public.qorpera_mail_call_recipients(p_review.action ->> 'arguments')) as receiver(address)) as listed
			cross join lateral public.qorpera_letters_to(p_review.profile_id, listed.address, p_review.created_at, false) as every
		where p_review.tool_name = 'send_mail' and p_review.decision = 'ask' and p_review.answer is null and thread.worker_id = (public.qorpera_run_worker(p_review.run_id)).id
			and every.thread_id is distinct from thread.id and every.state in ('on_its_way', 'sent', 'maybe_sent') order by every.at desc limit 5) as other
$$;

create function public.qorpera_letter_others_say(p_others jsonb)
returns text language sql stable set search_path = '' as $$
	select string_agg(format('%s %s %s, %s UTC: %s.', other.value ->> 'by', case other.value ->> 'state' when 'maybe_sent' then 'may have written to' else 'wrote to' end, other.value ->> 'to',
		to_char((other.value ->> 'at')::timestamptz at time zone 'UTC', 'FMDD Mon HH24:MI'), to_jsonb(left(other.value ->> 'subject', 80))::text), ' ' order by other.place) from jsonb_array_elements(p_others) with ordinality as other(value, place) where other.place <= 3
$$;

-- WHY: this is an answer and never an error, for the same reason as below. The next press would be refused again, and so for ever.
create function public.qorpera_letter_yes_waits(p_review public.qorpera_action_reviews)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_others constant jsonb := public.qorpera_letter_others(p_review); v_newest constant timestamptz := (v_others #>> '{0,at}')::timestamptz;
begin
	if v_newest is null or v_newest <= (select shown.shown_to from public.qorpera_letter_others_shown as shown where shown.review_id = p_review.id and shown.user_id = auth.uid()) then return null; end if;
	insert into public.qorpera_letter_others_shown(review_id, user_id, shown_to) values (p_review.id, auth.uid(), v_newest) on conflict (review_id, user_id) do update set shown_to = excluded.shown_to;
	return jsonb_build_object('reviewId', p_review.id, 'answer', null, 'inputId', null, 'savedRuleId', null, 'woke', false, 'others', v_others,
		'says', 'Not sent yet. Since this letter waits, somebody else here has written to them. ' || public.qorpera_letter_others_say(v_others) || ' Say yes again if it is to go all the same.');
end $$;

create function public.qorpera_letter_others_seen(p_review_id uuid, p_to timestamptz)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_review public.qorpera_action_reviews%rowtype;
begin
	select review.* into v_review from public.qorpera_action_reviews as review where review.id = p_review_id;
	if auth.uid() is null or not found or not public.qorpera_letter_may_answer(v_review) then raise exception 'There is no such letter' using errcode = 'P0002'; end if;
	if v_review.answer is not null or p_to is null or p_to > clock_timestamp() then return; end if;
	insert into public.qorpera_letter_others_shown as shown(review_id, user_id, shown_to) values (p_review_id, auth.uid(), p_to) on conflict (review_id, user_id) do update set shown_to = greatest(shown.shown_to, excluded.shown_to);
end $$;

create function public.qorpera_letter_others_pass()
returns void language plpgsql security definer set search_path = '' as $$
declare v_review public.qorpera_action_reviews; v_others jsonb; v_newest timestamptz; v_thread uuid;
begin
	for v_review in select open.* from public.qorpera_action_reviews as open join public.qorpera_wake_occurrences as wake on wake.run_id = open.run_id and wake.source_kind = 'worker-dispatch' and public.qorpera_thread_worker(wake.source_id)
			where open.tool_name = 'send_mail' and open.decision = 'ask' and open.answer is null and open.card_session_id is not null order by open.profile_id, open.created_at for update of open skip locked loop
		select coalesce(jsonb_agg(other.value order by other.place) filter (where (other.value ->> 'at')::timestamptz > coalesce(v_review.others_told_to, '-infinity')), '[]') into v_others from jsonb_array_elements(public.qorpera_letter_others(v_review)) with ordinality as other(value, place);
		v_newest := (v_others #>> '{0,at}')::timestamptz;
		continue when v_newest is null;
		update public.qorpera_action_reviews set others_told_to = v_newest where id = v_review.id;
		select thread.id into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(v_review.run_id)).id and thread.state <> 'ended';
		continue when not found;
		perform public.qorpera_thread_platform_says(v_thread, 'said', format('While %s waits for a yes: %s', public.qorpera_thread_question_says(v_review), public.qorpera_letter_others_say(v_others)), null, true, false);
	end loop;
end $$;

create function public.qorpera_thread_letters_lock(p_run_id uuid)
returns public.qorpera_threads language plpgsql security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(p_run_id)).id;
	if not found then return null; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera-thread-letters:' || v_thread.profile_id::text, 0));
	return v_thread;
end $$;

-- WHY: the words are an answer and never an error, because an error would take back the note that the thread has been told, and then it would be told for ever.
create function public.qorpera_thread_letter_held(p_run_id uuid, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_thread constant public.qorpera_threads := public.qorpera_thread_letters_lock(p_run_id);
	v_now constant timestamptz := clock_timestamp();
	v_knows constant boolean := nullif(btrim(p_request ->> 'knowsOf'), '') is not null;
	v_address text;
	v_answered timestamptz;
	v_others jsonb;
	v_newest timestamptz;
	v_told_at timestamptz;
	v_later text;
	v_meanwhile text;
	v_already jsonb;
	v_found jsonb := '[]';
	v_addresses text[] := '{}';
	v_told boolean := true;
begin
	if v_thread.id is null then return null; end if;
	-- WHY: the very letter it has sent before comes first. It does not go out again whatever the thread knows, and nobody is asked about it.
	v_already := public.qorpera_thread_letter_already(p_run_id, public.qorpera_mail_call_recipients(p_request::text), p_request);
	if v_already is not null then return jsonb_build_object('held', true, 'says', v_already #> '{already,says}', 'others', '[]'::jsonb, 'already', v_already -> 'already'); end if;
	for v_address in select distinct lower(btrim(receiver.value #>> '{}')) from jsonb_array_elements(case when jsonb_typeof(p_request -> 'to') = 'array' then p_request -> 'to' else '[]' end
			|| case when jsonb_typeof(p_request -> 'cc') = 'array' then p_request -> 'cc' else '[]' end) as receiver(value) order by 1 loop
		continue when v_address is null or v_address = '' or public.qorpera_threads_insider(v_thread.profile_id, v_address);
		-- WHY: who wrote to this thread last waits for its answer. What others wrote before that does not stand in the way, only what they wrote since.
		select letter.received_at into v_answered from public.qorpera_mail_received as letter where letter.profile_id = v_thread.profile_id and letter.delivery_id::text = lower(p_request ->> 'inReplyTo') and lower(letter.from_address) = v_address
			and letter.thread_id in (select mail.thread from public.qorpera_thread_mails(v_thread) as own join public.qorpera_company_mail_outbox as mail on mail.id = own.mail_id)
			and not exists (select 1 from public.qorpera_mail_received as later where later.profile_id = letter.profile_id and lower(later.from_address) = v_address and later.automated is not true and later.received_at > letter.received_at);
		select told.told_at into v_told_at from public.qorpera_thread_letters_told as told where told.thread_id = v_thread.id and told.address = v_address;
		select jsonb_agg(jsonb_build_object('by', left(other.by_name, 160), 'at', public.qorpera_thread_time(other.at), 'to', v_address, 'subject', left(coalesce(nullif(btrim(regexp_replace(other.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200),
			'says', left(coalesce(other.says, ''), 600), 'state', other.state) order by other.at desc), max(other.at),
			string_agg(left(other.by_name, 160) || case other.state when 'waits' then ' has a letter waiting to ' when 'allowed' then ' is about to write to ' when 'maybe_sent' then ' may have written to ' else ' has written to ' end || v_address || ' too: ' || to_jsonb(left(other.subject, 80))::text, '. ' order by other.at) filter (where other.at > v_told_at)
		into v_others, v_newest, v_later
		from (select every.* from public.qorpera_letters_to(v_thread.profile_id, v_address, coalesce(v_answered, v_now - interval '48 hours'), v_answered is null) as every where every.thread_id is distinct from v_thread.id order by every.at desc limit 5) as other;
		continue when v_others is null;
		v_found := v_found || v_others; v_addresses := v_addresses || v_address;
		-- WHY: within the hour the next try goes through whatever has come since, so that a busy address never keeps a thread going round. The answer names what has come.
		v_told := v_told and v_knows and coalesce(v_told_at > v_now - interval '1 hour' or v_told_at > v_newest, false);
		v_meanwhile := concat_ws('. ', v_meanwhile, v_later);
	end loop;
	if v_addresses = '{}' then return null; end if;
	if v_told then return jsonb_build_object('held', false, 'says', null, 'others', v_found) || case when v_meanwhile <> '' then jsonb_build_object('meanwhile', 'Meanwhile ' || v_meanwhile || '.') else '{}' end; end if;
	insert into public.qorpera_thread_letters_told as told(thread_id, address, told_at) select v_thread.id, listed.address, v_now from unnest(v_addresses) as listed(address)
	on conflict (thread_id, address) do update set told_at = excluded.told_at;
	return jsonb_build_object('held', true, 'others', v_found, 'says', 'Nothing of yours was sent. ' || (select string_agg(format('%s %s %s, %s UTC: %s.', other.value ->> 'by', case other.value ->> 'state' when 'waits' then 'has a letter waiting for a member''s yes to' when 'allowed' then 'is about to write to'
			when 'maybe_sent' then 'may have written to' else 'wrote to' end, other.value ->> 'to', to_char((other.value ->> 'at')::timestamptz at time zone 'UTC', 'FMDD Mon HH24:MI'), to_jsonb(left(other.value ->> 'subject', 80))::text), ' ' order by other.place) from jsonb_array_elements(v_found) with ordinality as other(value, place) where other.place <= 2)
		|| case when jsonb_array_length(v_found) > 2 then ' And ' || jsonb_array_length(v_found) - 2 || ' more.' else '' end || ' Read that first. If your letter is still needed, send it again and say in knowsOf what you know of theirs and why yours is needed.');
end $$;

create function public.qorpera_thread_letter_asks(p_binding jsonb, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_run constant public.qorpera_execution_runs := public.qorpera_native_tool_locked_run(p_binding);
begin
	if jsonb_typeof(p_request) is distinct from 'object' or jsonb_typeof(p_request -> 'to') is distinct from 'array' then raise exception 'Mail request is invalid' using errcode = '22023'; end if;
	return jsonb_build_object('schema', 'qorpera.thread-letter/v1') || coalesce(public.qorpera_thread_letter_held(v_run.id, p_request), '{"held":false,"says":null,"others":[]}');
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)', E'\tif v_session.status <> ''open'' then raise exception ''conversation is closed'' using errcode = ''55000''; end if;\n',
			E'\tif v_session.status <> ''open'' then raise exception ''conversation is closed'' using errcode = ''55000''; end if;\n\tif p_answer <> ''deny'' then\n\t\tv_others := public.qorpera_letter_yes_waits(v_review);\n\t\tif v_others is not null then return v_others; end if;\n\tend if;\n'],
		array['public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)', E'v_pending_body_bytes bigint; v_held boolean;\n', E'v_pending_body_bytes bigint; v_held boolean; v_others jsonb;\n'],
		array['public.qorpera_read_letters(uuid,uuid,integer)', E'''answers'', ''[]''::jsonb, ''answerIn'', case when may.answer then (asked.itself).card_session_id end)', E'''answers'', ''[]''::jsonb, ''answerIn'', case when may.answer then (asked.itself).card_session_id end, ''othersSince'', public.qorpera_letter_others(asked.itself))'],
		array['public.qorpera_thread_questions_pass(timestamptz)', E'\tif not public.qorpera_agreement_mails_on() then return; end if;\n', E'\tperform public.qorpera_letter_others_pass();\n\tif not public.qorpera_agreement_mails_on() then return; end if;\n'],
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'\tv_card_session uuid;', E'\tv_held jsonb; v_letter jsonb;\n\tv_card_session uuid;'],
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'\tif p_review ->> ''tool'' = ''gmail_block_sender'' and v_decision <> ''deny'' then\n', E'\tif p_review ->> ''tool'' = ''send_mail'' and v_decision <> ''deny'' then\n'
			|| E'\t\tv_letter := public.qorpera_mail_json_object(p_review #>> ''{action,arguments}'');\n'
			|| E'\t\tif jsonb_typeof(v_letter -> ''input'') = ''object'' then v_letter := v_letter -> ''input''; end if;\n'
			|| E'\t\tv_held := public.qorpera_thread_letter_held(v_run.id, v_letter);\n'
			|| E'\t\tif v_held -> ''held'' = ''true'' then\n'
			|| E'\t\t\tv_decision := ''deny''; v_built_in := ''none'';\n'
			|| E'\t\t\tp_review := jsonb_set(jsonb_set(p_review, ''{reason}'', to_jsonb(left(regexp_replace(v_held ->> ''says'', ''[[:cntrl:]]+'', '' '', ''g''), 500))), ''{proposedRule}'', ''null'');\n'
			|| E'\t\telsif v_held is not null then\n'
			|| E'\t\t\tp_review := jsonb_set(p_review, ''{action,details}'', case when jsonb_typeof(p_review #> ''{action,details}'') = ''object'' then p_review #> ''{action,details}'' else ''{}''::jsonb end\n'
			|| E'\t\t\t\t|| jsonb_build_object(''knows of it'', left(btrim(v_letter ->> ''knowsOf''), 300), ''also wrote'', (select string_agg((other.value ->> ''by'') || '', '' || (other.value ->> ''at'') || '': '' || (other.value ->> ''subject''), E''\\n'' order by other.place) from jsonb_array_elements(v_held -> ''others'') with ordinality as other(value, place) where other.place <= 5)));\n'
			|| E'\t\tend if;\n\tend if;\n\tif p_review ->> ''tool'' = ''gmail_block_sender'' and v_decision <> ''deny'' then\n'],
		array['public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)', E'''inReplyTo'',''attachments''] <> ''{}''::jsonb', E'''inReplyTo'',''attachments'',''knowsOf''] <> ''{}''::jsonb\n\t\tor coalesce(jsonb_typeof(p_request -> ''knowsOf''), ''string'') <> ''string'' or char_length(p_request ->> ''knowsOf'') > 300']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if v_i = 1 or v_patches[v_i - 1][1] <> v_patches[v_i][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001541000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i + 1][1] <> v_patches[v_i][1] then execute v_definition; end if;
	end loop;
end $$;

-- WHY: only what a thread sends by itself is held. A letter that a member has said yes to goes through qorpera_queue_agent_mail: they have read what the others wrote.
create or replace function public.qorpera_send_agent_mail(p_binding jsonb, p_call_id text, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_run constant public.qorpera_execution_runs := public.qorpera_native_tool_locked_run(p_binding); v_held jsonb; v_sent jsonb;
begin
	perform public.qorpera_assert_wake_work_allowed(v_run.id);
	if jsonb_typeof(p_request) = 'object' and public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then
		-- WHY: the threads' own lock comes before the company's. Whoever holds a conversation may wait for the second, and a thread that holds the first for a conversation.
		perform public.qorpera_thread_letters_lock(v_run.id);
		perform pg_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || v_run.profile_id::text, 0));
		v_held := public.qorpera_thread_letter_held(v_run.id, p_request);
	end if;
	if v_held -> 'held' = 'true' and not v_held ? 'already' then return jsonb_build_object('schema', 'qorpera.agent-mail-held/v1', 'runId', v_run.id, 'says', v_held -> 'says', 'others', v_held -> 'others'); end if;
	v_sent := public.qorpera_queue_agent_mail(v_run.id, p_binding, p_call_id, p_request);
	if not coalesce(v_held ? 'meanwhile', false) then return v_sent; end if;
	-- WHY: what the answer names the thread has been told, and it is not told again for it.
	update public.qorpera_thread_letters_told as told set told_at = clock_timestamp() from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(v_run.id)).id and told.thread_id = thread.id
		and told.address in (select listed.address from jsonb_array_elements_text((v_sent -> 'to') || (v_sent -> 'cc')) as listed(address));
	return v_sent || jsonb_build_object('meanwhile', v_held -> 'meanwhile');
end $$;

revoke all on function public.qorpera_letter_others(public.qorpera_action_reviews), public.qorpera_letter_others_say(jsonb), public.qorpera_letter_yes_waits(public.qorpera_action_reviews), public.qorpera_letter_others_seen(uuid,timestamptz),
	public.qorpera_letter_others_pass() from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_letter_others_seen(uuid,timestamptz) to authenticated;
revoke all on function public.qorpera_letter_thread(public.qorpera_company_mail_outbox), public.qorpera_letters_to(uuid,text,timestamptz,boolean), public.qorpera_thread_letters_lock(uuid), public.qorpera_thread_letter_held(uuid,jsonb),
	public.qorpera_thread_letter_asks(jsonb,jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_thread_letter_asks(jsonb,jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_thread_letter_asks', 'binding');
