create function public.qorpera_thread_letter_others_signed(p_thread_id uuid, p_seq bigint, p_review public.qorpera_action_reviews, p_others jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_thread_letter_signed(p_thread_id, p_seq, p_review, 'others');
	update public.qorpera_thread_entries set letter = letter || jsonb_build_object('others', (select coalesce(jsonb_agg(jsonb_build_object('by', left(other.value ->> 'by', 160), 'byUserId', other.value -> 'byUserId', 'to', left(other.value ->> 'to', 320), 'at', other.value -> 'at',
			'subject', left(other.value ->> 'subject', 200), 'state', other.value -> 'state') order by other.place), '[]') from jsonb_array_elements(p_others) with ordinality as other(value, place) where other.place <= 5))
	where thread_id = p_thread_id and seq = p_seq and letter is not null;
end $$;
revoke all on function public.qorpera_thread_letter_others_signed(uuid, bigint, public.qorpera_action_reviews, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_to text := pg_get_functiondef('public.qorpera_letters_to(uuid,text,timestamptz,boolean)'::regprocedure);
	v_others text := pg_get_functiondef('public.qorpera_letter_others(public.qorpera_action_reviews)'::regprocedure);
	v_cuts constant text[][] := array[
		array[$patch$ says text, state text)$patch$, $patch$ says text, state text, by_user_id uuid)$patch$],
		array[$patch$then 'maybe_sent' else 'on_its_way' end$patch$, $patch$then 'maybe_sent' else 'on_its_way' end,
		case when public.qorpera_company_member_name(mail.profile_id, mail.member_user_id) is not null then mail.member_user_id end$patch$],
		array[$patch$then 'waits' else 'allowed' end$patch$, $patch$then 'waits' else 'allowed' end, null::uuid$patch$]];
	v_by constant text := $patch$jsonb_build_object('by', left(other.by_name, 160), $patch$;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_cuts, 1) loop
		if (char_length(v_to) - char_length(replace(v_to, v_cuts[v_i][1], ''))) / char_length(v_cuts[v_i][1]) <> 1 then
			raise exception '20261001573000 does not know qorpera_letters_to any more (%)', v_i; end if;
		v_to := replace(v_to, v_cuts[v_i][1], v_cuts[v_i][2]);
	end loop;
	if (char_length(v_others) - char_length(replace(v_others, v_by, ''))) / char_length(v_by) <> 1 then raise exception '20261001573000 does not know qorpera_letter_others any more'; end if;
	drop function public.qorpera_letters_to(uuid, text, timestamptz, boolean);
	execute v_to;
	execute replace(v_others, v_by, v_by || $patch$'byUserId', other.by_user_id, $patch$);
end $do$;
revoke all on function public.qorpera_letters_to(uuid, text, timestamptz, boolean) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_check constant text := (select known.conname from pg_constraint as known where known.conrelid = 'public.qorpera_thread_entries'::regclass and known.contype = 'c' and pg_get_constraintdef(known.oid) like '%''lapsed''%');
	v_definition text := pg_get_functiondef('public.qorpera_letter_others_pass()'::regprocedure);
	v_cuts constant text[][] := array[
		array[$patch$perform public.qorpera_thread_platform_says(v_thread, 'said', format('While %s waits for a yes: %s'$patch$, $patch$perform public.qorpera_thread_letter_others_signed(v_thread, public.qorpera_thread_platform_says(v_thread, 'said', format('While %s waits for a yes: %s'$patch$],
		array[$patch$public.qorpera_letter_others_say(v_others)), null, true, false);$patch$, $patch$public.qorpera_letter_others_say(v_others)), null, true, false), v_review, v_others);$patch$]];
	v_i integer;
begin
	execute format('alter table public.qorpera_thread_entries drop constraint %I, add constraint %I check (jsonb_typeof(letter) = ''object'' and letter ->> ''kind'' in (''yes'', ''no'', ''corrected'', ''again'', ''left'', ''unsure'', ''failed'', ''lapsed'', ''fell'', ''others''))', v_check, v_check);
	for v_i in 1 .. array_length(v_cuts, 1) loop
		if (char_length(v_definition) - char_length(replace(v_definition, v_cuts[v_i][1], ''))) / char_length(v_cuts[v_i][1]) <> 1 then
			raise exception '20261001573000 does not know qorpera_letter_others_pass any more (%)', v_i; end if;
		v_definition := replace(v_definition, v_cuts[v_i][1], v_cuts[v_i][2]);
	end loop;
	execute v_definition;
end $do$;
