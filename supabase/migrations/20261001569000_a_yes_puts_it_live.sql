set local lock_timeout = '3s';

create function public.qorpera_surface_is_ours_to_publish(p_surface public.qorpera_surfaces)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_surface.status = 'active' and p_surface.source_kind = 'code_repo' and p_surface.repository_key is not null and p_surface.publish_target = 'qorpera_edge'
		and exists (select 1 from public.qorpera_company_sites as site where site.id = p_surface.site_id and site.taken_down_at is null)
$$;
revoke all on function public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces) from public, anon, authenticated, service_role;
comment on function public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces) is 'Whether a yes alone can put a change of this page live: it is served here, and nobody has to look it through first.';

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_summary_json(public.qorpera_surfaces)', $patch$	select jsonb_build_object(
		'id', p_surface.id,$patch$, $patch$	select jsonb_build_object('yesPutsLive', public.qorpera_surface_is_ours_to_publish(p_surface)) || jsonb_build_object(
		'id', p_surface.id,$patch$],
		array['public.qorpera_approve_session_all(uuid)', $patch$	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
$patch$, $patch$	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
	-- WHY: this yes was given to a button that says it goes live. It holds for this session alone and is written nowhere, so the next yes is asked for again.
	if current_setting('qorpera.yes_puts_live', true) = p_session_id::text then v_surface.auto_publish := true; end if;
$patch$],
		array['public.qorpera_approve_session_all(uuid)', $patch$				v_deferred_for_reconcile := true;
$patch$, $patch$				v_deferred_for_reconcile := true;
				if current_setting('qorpera.yes_puts_live', true) = p_session_id::text then
					update public.qorpera_surface_reconciliations set auto_publish_after = true, updated_at = clock_timestamp() where id = v_rec.id; end if;
$patch$]];
	v_i integer; v_definition text; v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001569000 does not know % any more (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

create function public.qorpera_yes_puts_it_live(p_session_id uuid, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_answer jsonb;
begin
	select surface.* into v_surface from public.qorpera_surface_sessions as session join public.qorpera_surfaces as surface on surface.id = session.surface_id where session.id = p_session_id;
	if not found then raise exception 'There is no such session' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id, true);
	if not public.qorpera_surface_is_ours_to_publish(v_surface) then
		raise exception 'This does not go live by a yes alone' using errcode = '55000', detail = 'not_ours_to_publish'; end if;
	perform set_config('qorpera.yes_puts_live', p_session_id::text, true);
	v_answer := public.qorpera_answer_shown_work(p_session_id, p_shown, true);
	perform set_config('qorpera.yes_puts_live', '', true);
	return v_answer;
end $$;
revoke all on function public.qorpera_yes_puts_it_live(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_yes_puts_it_live(uuid, jsonb) to authenticated;
comment on function public.qorpera_yes_puts_it_live(uuid, jsonb) is
	'A yes to exactly what was shown, given to a button that says it goes live: the work lands and is published with it, whatever the page does by itself. Refused with the detail not_ours_to_publish where a yes alone cannot do that.';
