set local lock_timeout = '3s';

do $do$
declare v_definition text := pg_get_functiondef('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure);
	v_old constant text := $old$			when v_code = 'CODING_PUBLICATION_UNFINISHED' then
$old$;
	v_new constant text := $new$			when v_code = 'CODING_FOLDER_BOUNDARY_REFUSED' then
				'The coding turn did its work, but the company folder refused a file it changed that a session may not change, so '
				|| 'nothing was handed in. That change must be taken back first; finishing again before that ends the same way.'
			when v_code = 'CODING_PUBLICATION_UNFINISHED' or p_summary like 'Handing in the work did not finish,%' then
$new$;
begin
	if position('CODING_FOLDER_BOUNDARY_REFUSED' in v_definition) > 0 then
		raise exception '20261001576000_a_refused_hand_in_says_so is already applied' using errcode = '55000'; end if;
	if (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old) <> 1 then
		raise exception '20261001576000 does not know qorpera_coding_turn_failure any more' using errcode = '55000'; end if;
	execute replace(v_definition, v_old, v_new);
end $do$;
