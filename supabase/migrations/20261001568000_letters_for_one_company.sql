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

-- WHY: a fault of the platform's mail holds a letter back while it lasts. It changes nothing of what a thread may do, or that would come and go with every fault.
create function public.qorpera_thread_letters_on(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.letters_from >= company.threads_from)
		and (public.qorpera_agreement_mails_on() or exists (select 1 from public.qorpera_platform_mails as sender where sender.mail = 'login' and sender.trouble is not null))
$$;
comment on function public.qorpera_thread_letters_on(uuid) is
	'Whether the threads of this company may write letters to people outside. Whether one can go out this moment is asked when it is sent (qorpera_agreement_mails_on).';

create function public.qorpera_switch_thread_letters(p_profile_id uuid, p_on boolean)
returns timestamptz language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_company public.qorpera_fill_places_companies%rowtype;
begin
	if p_on is null then raise exception 'Say whether letters go on or off' using errcode = '22023'; end if;
	select company.* into v_company from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	if not found or v_company.threads_from is null then raise exception 'Threads are not on in this company' using errcode = '55000'; end if;
	if not p_on then
		update public.qorpera_fill_places_companies set letters_from = null where profile_id = p_profile_id;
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
revoke all on function public.qorpera_thread_letters_on(uuid), public.qorpera_switch_thread_letters(uuid, boolean), public.qorpera_thread_letter_may_go(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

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
			|| E'\tif jsonb_typeof(p_request) = ''object'' and public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then\n']];
	v_definition text; v_count integer; v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][3], ''))) / length(v_patches[v_i][3]);
		if v_count <> v_patches[v_i][2]::integer then raise exception '20261001568000: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][3], v_patches[v_i][4]);
	end loop;
end $do$;
