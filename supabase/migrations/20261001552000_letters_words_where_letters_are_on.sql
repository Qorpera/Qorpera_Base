do $$
begin
	if to_regprocedure('public.qorpera_threads_letter_has(public.qorpera_mail_received)') is null or to_regprocedure('public.qorpera_agreement_mails_on()') is null then
		raise exception '20261001552000 stands on 20261001544000_who_has_a_letter' using errcode = '55000'; end if;
	if strpos(pg_get_functiondef('public.qorpera_threads_letters(uuid,integer)'::regprocedure), 'Somebody outside') > 0 then
		raise exception '20261001552000_letters_words_where_letters_are_on is already applied' using errcode = '55000'; end if;
end $$;

do $do$
declare v_i integer; v_count integer; v_definition text := pg_catalog.pg_get_functiondef('public.qorpera_threads_letters(uuid,integer)'::regprocedure); v_patches constant text[][] := array[
	array['left(letter.from_address, 254) as sender', $patch$case when public.qorpera_agreement_mails_on() then left(letter.from_address, 254) else 'Somebody outside' end as sender$patch$],
	array[$patch$left(coalesce(nullif(btrim(regexp_replace(letter.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200) as subject$patch$,
		$patch$case when public.qorpera_agreement_mails_on() then left(coalesce(nullif(btrim(regexp_replace(letter.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200) else 'Not said while letters are off' end as subject$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]);
		if v_count <> 1 then raise exception '20261001552000: qorpera_threads_letters has changed (% places for %)', v_count, v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;
comment on function public.qorpera_threads_letters(uuid, integer) is
	'The newest letters from outside, as a round of a thread hears of them: when, to which mailbox and who has each. Who wrote and the subject stand there only where the threads may write letters (qorpera_agreement_mails_on); elsewhere both are fixed words.';
