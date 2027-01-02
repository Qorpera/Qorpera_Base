do $do$
declare
	v_edit record;
	v_definition text;
begin
	if to_regprocedure('public.qorpera_answer_shown_work(uuid,jsonb,boolean,text)') is null or to_regprocedure('public.qorpera_surface_change_version(public.qorpera_surface_changes)') is null then
		raise exception '20261001554000 stands on 20261001523600 and 20261001550000' using errcode = '55000'; end if;
	for v_edit in select * from (values
		('public.qorpera_answer_shown_work(uuid,jsonb,boolean,text)'::regprocedure,
			$old$jsonb_object_agg(change.id, change.head_sha)$old$,
			$new$jsonb_object_agg(change.id, public.qorpera_surface_change_version(change))$new$),
		('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
			$old$		'changes', coalesce(changes_agg.items, '[]'::jsonb),
$old$,
			$new$		'changes', coalesce(changes_agg.items, '[]'::jsonb), 'shownBy', 'version',
$new$)
	) as edit(function, before, after) loop
		v_definition := pg_catalog.pg_get_functiondef(v_edit.function);
		if length(v_definition) - length(replace(v_definition, v_edit.before, '')) <> length(v_edit.before) then
			raise exception '20261001554000: % has changed', v_edit.function; end if;
		execute replace(v_definition, v_edit.before, v_edit.after);
	end loop;
end $do$;

comment on function public.qorpera_answer_shown_work(uuid, jsonb, boolean, text) is
	'20261001554000: a yes or a no to exactly the open changes that were shown, each with its version. Anything more, less or newer in the session refuses both. '
	'For work with commits the version is the commit. shownBy on the session says that versions are asked for here.';
