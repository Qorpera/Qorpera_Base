do $$
begin
	if to_regprocedure('public.qorpera_mail_unchecked_recipients(uuid,text[])') is null or to_regprocedure('public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)') is null then
		raise exception '20261001553000 stands on 20261001540000_a_threads_question_gets_its_card' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_mail_first_letters(uuid,uuid,text[])') is not null then
		raise exception '20261001553000_a_first_letter_waits_for_a_yes is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: a yes opens an address through the letter that went, and a letter that was taken back or never got through opens none. While the yes is being carried out its letter is not there yet, so for that moment the yes itself counts, in its own run.
create function public.qorpera_mail_first_letters(p_run_id uuid, p_profile_id uuid, p_addresses text[])
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(waits.address order by waits.address), '{}') from (
		select unchecked.address from unnest(public.qorpera_mail_unchecked_recipients(p_profile_id, p_addresses)) as unchecked(address)
		union
		select asked.address from (select lower(btrim(item)) as address from unnest(p_addresses) as item) as asked
		where public.qorpera_thread_worker((public.qorpera_run_worker(p_run_id)).id) and not public.qorpera_threads_insider(p_profile_id, asked.address)
			and not exists (select 1 from public.qorpera_company_mail_outbox as mail
				where mail.profile_id = p_profile_id and mail.status not in ('cancelled', 'failed') and asked.address = any (mail.recipients_to || mail.recipients_cc))
			and not exists (select 1 from public.qorpera_action_reviews as review
				where review.profile_id = p_profile_id and review.consumed_at is not null and asked.address = any (public.qorpera_mail_call_recipients(review.action ->> 'arguments'))
					and (review.tool_name in ('gmail_send_message', 'gmail_send_draft') or review.tool_name = 'send_mail' and review.consumed_run_id = p_run_id
						and not exists (select 1 from public.qorpera_company_mail_outbox as mail where mail.run_id = p_run_id and (public.qorpera_letter_review(mail)).id = review.id)))) as waits
$$;
comment on function public.qorpera_mail_first_letters(uuid, uuid, text[]) is
	'Of these addresses, the ones a letter waits for a member''s yes to. For a thread: everybody outside whom the company has never written to, also when they have written to it. For any other agent: what qorpera_mail_unchecked_recipients says.';
revoke all on function public.qorpera_mail_first_letters(uuid, uuid, text[]) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_record_action_review(jsonb,jsonb)', 'public.qorpera_mail_unchecked_recipients(v_run.profile_id,', 'public.qorpera_mail_first_letters(v_run.id, v_run.profile_id,'],
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'and lower(letter.from_address) = any (v_unchecked))\n', E'and letter.sender_unchecked and lower(letter.from_address) = any (v_unchecked))\n'],
		array['public.qorpera_record_action_review(jsonb,jsonb)', E'else ''Nobody at this address has written to the company, and it has never written to them, so a member decides. '' end',
			E'when exists (select 1 from public.qorpera_mail_received as letter where letter.profile_id = v_run.profile_id and lower(letter.from_address) = any (v_unchecked))\n'
			|| E'\t\t\t\tthen ''The company has never written to this address before, so a member decides. ''\n'
			|| E'\t\t\t\telse ''Nobody at this address has written to the company, and it has never written to them, so a member decides. '' end'],
		array['public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)', 'public.qorpera_mail_unchecked_recipients(v_run.profile_id,', 'public.qorpera_mail_first_letters(v_run.id, v_run.profile_id,'],
		array['public.qorpera_queue_agent_mail(uuid,jsonb,text,jsonb)', E'case when public.qorpera_threads_on(v_run.profile_id)\n',
			E'case when public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id)\n'
			|| E'\t\t\tthen ''The company has never written to that address; the first letter to it needs a member''''s yes''\n'
			|| E'\t\t\twhen public.qorpera_threads_on(v_run.profile_id)\n'],
		array['public.qorpera_letter_asks(public.qorpera_action_reviews)', E'\t\t\twhen v_rule is not null then ''asks_rule''\n',
			E'\t\t\twhen v_rule is not null then ''asks_rule''\n'
			|| E'\t\t\twhen v_who is not null then case when exists (select 1 from public.qorpera_mail_received as received where received.profile_id = p_review.profile_id and not received.sender_unchecked and lower(received.from_address) = any (string_to_array(v_who, '', '')) and received.received_at < p_review.created_at) then ''first_answer'' else ''first_letter'' end\n'],
		array['public.qorpera_letter_asks(public.qorpera_action_reviews)', E'''by'', null, ''at'', null, ', E'''by'', null, ''at'', null, ''who'', v_who, '],
		array['public.qorpera_letter_asks(public.qorpera_action_reviews)', E'declare v_rule text; ',
			E'declare v_rule text; v_who constant text := case when public.qorpera_thread_worker((public.qorpera_run_worker(p_review.run_id)).id) then p_review.action #>> ''{details,uncheckedAddress}'' end; ']];
	v_definition text; v_count integer; v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001553000: % has changed (% places for %)', v_patches[v_i][1], v_count, v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;
