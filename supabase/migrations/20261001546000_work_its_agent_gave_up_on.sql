set local lock_timeout = '3s';

-- WHY: what an agent found false of its own sentence warns whoever is about to publish the work. Once it has shown another sentence that holds, or somebody has asked for more since, the finding is not about what stands there now.
create function public.qorpera_surface_session_gave_up(p_session public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('at', finding.found_at, 'says', finding.says, 'part', finding.part, 'saw', finding.saw, 'same', finding.same, 'strangerSaw', nullif(btrim(finding.stranger_saw), ''))
	from (select newest.* from public.qorpera_to_prove_findings as newest where newest.session_id = p_session.id order by newest.found_at desc, newest.id limit 1) as finding
	where not exists (select 1 from public.qorpera_to_prove_hand_ins as said where said.session_id = p_session.id and said.shown_entry_id is not null)
		and not exists (select 1 from public.qorpera_surface_session_messages as message where message.session_id = p_session.id and message.author_kind = 'member' and message.created_at > finding.found_at)
$$;
revoke all on function public.qorpera_surface_session_gave_up(public.qorpera_surface_sessions) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_function constant regprocedure := 'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure;
	v_old constant text := $old$'clashes', public.qorpera_surface_session_clashes(p_session),$old$;
	v_definition constant text := pg_catalog.pg_get_functiondef(v_function);
begin
	if length(v_definition) - length(replace(v_definition, v_old, '')) <> length(v_old) then
		raise exception '20261001546000: % has changed', v_function; end if;
	execute replace(v_definition, v_old, v_old || ' ''gaveUp'', public.qorpera_surface_session_gave_up(p_session),');
end $do$;
