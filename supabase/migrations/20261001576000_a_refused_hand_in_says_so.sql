set local lock_timeout = '3s';

do $do$
declare v_definition text := pg_get_functiondef('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure);
	v_patch text[];
begin
	if position('CODING_FOLDER_BOUNDARY_HELD' in v_definition) > 0 then
		raise exception '20261001576000_a_refused_hand_in_says_so is already applied' using errcode = '55000'; end if;
	foreach v_patch slice 1 in array array[
		array[$old$	elsif p_summary ~ '\[code=CODING_COMPLETION_REFUSED\]\s*$' then
$old$, $new$	elsif p_summary like 'Nothing was handed in. %' and p_summary ~ '\[code=CODING_FOLDER_BOUNDARY_HELD:[A-Z_]{1,42}\]\s*$' then
		v_code := substring(p_summary from '\[code=(CODING_FOLDER_BOUNDARY_HELD:[A-Z_]{1,42})\]\s*$');
		v_report := regexp_replace(p_summary, '\s*\[code=CODING_FOLDER_BOUNDARY_HELD:[A-Z_]{1,42}\]\s*$', '');
	elsif p_summary ~ '\[code=CODING_COMPLETION_REFUSED\]\s*$' then
$new$],
		array[$old$			when v_code = 'CODING_PUBLICATION_UNFINISHED' then
$old$, $new$			when v_code = 'CODING_FOLDER_BOUNDARY_REFUSED' or v_code ~ '^CODING_FOLDER_BOUNDARY_HELD:(UNSAVED|REFUSED_)' then
				'The coding turn did its work, but the company folder did not take a file this turn changed, so nothing was handed in.'
			when v_code = 'CODING_PUBLICATION_UNFINISHED' or p_summary like 'Handing in the work did not finish,%' then
$new$]] loop
		if (length(v_definition) - length(replace(v_definition, v_patch[1], ''))) / length(v_patch[1]) <> 1 then
			raise exception '20261001576000 does not know qorpera_coding_turn_failure any more' using errcode = '55000'; end if;
		v_definition := replace(v_definition, v_patch[1], v_patch[2]);
	end loop;
	execute v_definition;
end $do$;
