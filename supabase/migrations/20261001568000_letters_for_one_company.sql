set local lock_timeout = '3s';

do $$
begin
	if to_regprocedure('public.qorpera_mail_first_letters(uuid,uuid,text[])') is null or strpos(pg_get_functiondef('public.qorpera_threads_letters(uuid,integer)'::regprocedure), 'qorpera_agreement_mails_on') = 0 then
		raise exception '20261001568000 stands on 20261001552000_letters_words_where_letters_are_on and 20261001553000_a_first_letter_waits_for_a_yes' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_letters_on(uuid)') is not null then
		raise exception '20261001568000_letters_for_one_company is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_fill_places_companies add column letters_from timestamptz;
comment on column public.qorpera_fill_places_companies.letters_from is
	'20261001568000: since when the threads of this company may write letters to people outside. Empty is off, and so is a time before threads_from: threads that are switched on anew begin without letters.';

create function public.qorpera_thread_letters_switched_on(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.letters_from >= company.threads_from)
$$;

-- WHY: a fault of the platform's mail holds a letter back while it lasts, and it neither takes from a thread what it may do nor gives it. So the operator's own switch is asked, read as JSON because it is there only from 20261001531000 on.
create function public.qorpera_thread_letters_on(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_thread_letters_switched_on(p_profile_id)
		and (public.qorpera_agreement_mails_on() or coalesce((select (to_jsonb(settings) ->> 'agreements')::boolean from public.qorpera_login_mail_settings as settings limit 1), false))
$$;
comment on function public.qorpera_thread_letters_on(uuid) is
	'Whether the threads of this company may write letters to people outside. Whether one can go out this moment is asked when it is sent (qorpera_agreement_mails_on).';

-- WHY: whoever switches letters off wants none to go any more. What a member sends is theirs, also when they corrected a thread's letter.
-- The minute's pass looks over every company, and every send of a company waits for its mail. So it takes that only where a thread's letter is really there, and leaves a busy company to the next pass.
create function public.qorpera_thread_letters_taken_back(p_profile_id uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_now constant timestamptz := clock_timestamp(); v_profile uuid; v_mail public.qorpera_company_mail_outbox; v_thread uuid; v_count integer := 0;
begin
	for v_profile in with waits as materialized (
			select mail as itself from public.qorpera_company_mail_outbox as mail where mail.status in ('pending', 'retrying', 'delivering') and mail.member_user_id is null and (mail.status <> 'delivering' or mail.lease_expires_at <= v_now)
				and (p_profile_id is null or mail.profile_id = p_profile_id) and exists (select 1 from public.qorpera_threads as thread where thread.profile_id = mail.profile_id)
		) select distinct (waits.itself).profile_id from waits where not public.qorpera_thread_letters_switched_on((waits.itself).profile_id) and public.qorpera_letter_thread(waits.itself) is not null order by 1 loop
		if p_profile_id is not null then perform pg_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || v_profile::text, 0));
		elsif not pg_try_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || v_profile::text, 0)) then continue; end if;
		for v_mail in select mail.* from public.qorpera_company_mail_outbox as mail where mail.profile_id = v_profile and mail.member_user_id is null
			and (mail.status in ('pending', 'retrying') or mail.status = 'delivering' and mail.lease_expires_at <= v_now) order by mail.created_at, mail.id for update skip locked loop
			v_thread := public.qorpera_letter_thread(v_mail);
			continue when v_thread is null;
			update public.qorpera_company_mail_outbox set status = 'cancelled', settled_at = v_now, lease_id = null, lease_expires_at = null,
				last_error = 'Letters were switched off' || case when v_mail.attempt_count > 0 then '; an earlier attempt may have gone out' else '' end where id = v_mail.id;
			perform public.qorpera_thread_platform_says(v_thread, 'said', format('Letters are off in this company now. Your letter "%s" to %s %s', left(v_mail.subject, 200), left(array_to_string(v_mail.recipients_to, ', '), 300),
				case when v_mail.attempt_count > 0 then 'had been tried before, and nobody knows whether it arrived. It is not tried again.' else 'was taken back and has not gone out.' end), null, true, false);
			v_count := v_count + 1;
		end loop;
	end loop;
	return v_count;
end $$;

create function public.qorpera_switch_thread_letters(p_profile_id uuid, p_on boolean)
returns timestamptz language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_company public.qorpera_fill_places_companies%rowtype;
begin
	if p_on is null then raise exception 'Say whether letters go on or off' using errcode = '22023'; end if;
	-- WHY: the company's mail before its other rows, as when a letter is sent. Nothing is queued between the switch and what it takes back.
	perform pg_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || p_profile_id::text, 0));
	select company.* into v_company from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	if not found or v_company.threads_from is null then raise exception 'Threads are not on in this company' using errcode = '55000'; end if;
	if not p_on then
		update public.qorpera_fill_places_companies set letters_from = null where profile_id = p_profile_id;
		perform public.qorpera_thread_letters_taken_back(p_profile_id);
		return null;
	end if;
	if v_company.letters_from >= v_company.threads_from then return v_company.letters_from; end if;
	if not public.qorpera_agreement_mails_on() then raise exception 'Letters stay off. Nobody is told of an agreement by mail at the moment, and without that no letter goes out' using errcode = '55000'; end if;
	update public.qorpera_fill_places_companies set letters_from = clock_timestamp() where profile_id = p_profile_id returning letters_from into v_company.letters_from;
	return v_company.letters_from;
end $$;

create function public.qorpera_thread_letter_may_go(p_profile_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	if not public.qorpera_agreement_mails_on() then raise exception 'Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.' using errcode = '55000'; end if;
	if not public.qorpera_thread_letters_on(p_profile_id) then raise exception 'Not sent. Letters are off in this company, so none goes out.' using errcode = '55000'; end if;
end $$;
revoke all on function public.qorpera_thread_letters_switched_on(uuid), public.qorpera_thread_letters_taken_back(uuid), public.qorpera_thread_letters_on(uuid), public.qorpera_switch_thread_letters(uuid, boolean), public.qorpera_thread_letter_may_go(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_thread_turn(jsonb)', '1', '''mails'', public.qorpera_agreement_mails_on()', '''mails'', public.qorpera_thread_letters_on(v_thread.profile_id)'],
		array['public.qorpera_threads_letters(uuid,integer)', '2', 'public.qorpera_agreement_mails_on()', 'public.qorpera_thread_letters_on(p_profile_id)'],
		array['public.qorpera_thread_question_answered(public.qorpera_action_reviews,boolean,text)', '1',
			E'\t\tif not public.qorpera_agreement_mails_on() then raise exception ''Not sent. Nobody here is told of an agreement by mail at the moment, so no letter goes out.'' using errcode = ''55000''; end if;\n',
			E'\t\tperform public.qorpera_thread_letter_may_go(p_review.profile_id);\n'],
		array['public.qorpera_send_agent_mail(jsonb,text,jsonb)', '1',
			E'\tif jsonb_typeof(p_request) = ''object'' and public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then\n',
			E'\tif public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then perform public.qorpera_thread_letter_may_go(v_run.profile_id); end if;\n'
			|| E'\tif jsonb_typeof(p_request) = ''object'' and public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then\n'],
		array['public.qorpera_claim_company_mail(integer,uuid)', '1', E'\t\t\tand (mail.lease_expires_at is null or mail.lease_expires_at <= v_now)\n',
			E'\t\t\tand (mail.lease_expires_at is null or mail.lease_expires_at <= v_now)\n'
			|| E'\t\t\tand (mail.member_user_id is not null or not exists (select 1 from public.qorpera_threads as thread where thread.profile_id = mail.profile_id) or public.qorpera_thread_letters_switched_on(mail.profile_id) or public.qorpera_letter_thread(mail) is null)\n'],
		array['public.qorpera_thread_questions_pass(timestamptz)', '1', E'\t-- WHY: who pays for a thread may leave, or only read from then on.', E'\tperform public.qorpera_thread_letters_taken_back();\n\t-- WHY: who pays for a thread may leave, or only read from then on.'],
		array['public.qorpera_read_letters(uuid,uuid,integer)', '1', '(sent.status <> ''cancelled'' or sent.attempt_count > 0 or correction.review_id is not null)',
			'(sent.status <> ''cancelled'' or sent.attempt_count > 0 or correction.review_id is not null or sent.last_error = ''Letters were switched off'')'],
		array['public.qorpera_read_letters(uuid,uuid,integer)', '1', '''mayCorrect'', false, ''maybeSent'', ', '''mayCorrect'', false, ''takenBack'', coalesce(mail.status = ''cancelled'' and starts_with(mail.last_error, ''Letters were switched off''), false), ''maybeSent'', ']];
	v_definition text; v_count integer; v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][3], ''))) / length(v_patches[v_i][3]);
		if v_count <> v_patches[v_i][2]::integer then raise exception '20261001568000: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][3], v_patches[v_i][4]);
	end loop;
end $do$;
