do $do$
declare
	v_check constant text := (select known.conname from pg_constraint as known where known.conrelid = 'public.qorpera_thread_entries'::regclass and known.contype = 'c' and pg_get_constraintdef(known.oid) like '%''lapsed''%');
	v_definition text := pg_get_functiondef('public.qorpera_letter_others_pass()'::regprocedure);
	v_cuts constant text[][] := array[
		array[$patch$perform public.qorpera_thread_platform_says(v_thread, 'said', format('While %s waits for a yes: %s'$patch$, $patch$perform public.qorpera_thread_letter_signed(v_thread, public.qorpera_thread_platform_says(v_thread, 'said', format('While %s waits for a yes: %s'$patch$],
		array[$patch$public.qorpera_letter_others_say(v_others)), null, true, false);$patch$, $patch$public.qorpera_letter_others_say(v_others)), null, true, false), v_review, 'others');$patch$]];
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
