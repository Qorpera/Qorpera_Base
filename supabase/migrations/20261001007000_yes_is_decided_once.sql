set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_approved_sessions(uuid,timestamptz)') is null
		or to_regprocedure('public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)') is null then
		raise exception '20261001007000 needs 20260930981000 and 20261001001000'; end if;
end $$;

alter table public.qorpera_surfaces add column applies_directly boolean not null default false;
alter table public.qorpera_surface_sessions add column applies_directly boolean not null default false;
comment on column public.qorpera_surfaces.applies_directly is
	'20261001007000: finished work goes live here without a member''s yes. Decided when the interface is made. A later kind, icon or slug can only take it away.';
comment on column public.qorpera_surface_sessions.applies_directly is
	'20261001007000: this session''s work goes live without a member''s yes. Decided when the session is made; joining a mission takes it away.';

update public.qorpera_surfaces set applies_directly = true
where public.qorpera_surface_is_direct_apply(archetype, source_kind, surface_kind, slug, icon);

update public.qorpera_surface_sessions as session set applies_directly = true
from public.qorpera_surfaces as surface
where surface.id = session.surface_id and surface.applies_directly and session.mission_id is null
	and (surface.source_kind = 'folder' or (
		session.state not in ('queued', 'running', 'reconciling', 'reconciling_running') and not exists (
			select 1 from public.qorpera_surface_changes as change
			where change.session_id = session.id and change.status in ('staged', 'conflicted', 'merging'))));

create function public.qorpera_surface_decide_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	new.applies_directly := (tg_op = 'INSERT' or old.applies_directly)
		and public.qorpera_surface_is_direct_apply(new.archetype, new.source_kind, new.surface_kind, new.slug, new.icon);
	return new;
end $$;
create trigger qorpera_surface_decide_yes
	before insert or update of archetype, source_kind, surface_kind, slug, icon on public.qorpera_surfaces
	for each row execute function public.qorpera_surface_decide_yes();

create function public.qorpera_surface_session_decide_yes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	new.applies_directly := new.mission_id is null and case when tg_op = 'UPDATE' then old.applies_directly else
		coalesce((select surface.applies_directly from public.qorpera_surfaces as surface where surface.id = new.surface_id), false) end;
	return new;
end $$;
create trigger qorpera_surface_session_decide_yes
	before insert or update of mission_id on public.qorpera_surface_sessions
	for each row execute function public.qorpera_surface_session_decide_yes();

revoke all on function public.qorpera_surface_decide_yes(), public.qorpera_surface_session_decide_yes()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare
	v_asks constant text := 'public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon)';
	v_work constant text := '(v_surface.applies_directly and not exists (select 1 from public.qorpera_surface_changes as change'
		' join public.qorpera_surface_sessions as author on author.id = change.session_id'
		' where change.id = any(v_rec.selected_change_ids) and not author.applies_directly))';
	v_patches constant text[][] := array[
		array['public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)', '1',
			v_asks, 'v_session.applies_directly and v_surface.applies_directly'],
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', '1',
			v_asks, 'v_surface.applies_directly'],
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', '1',
			E'\t\t\t\t\tor (v_direct_apply_job and v_surface.source_kind = ''code_repo''))\n',
			E'\t\t\t\t\tor (v_direct_apply and v_surface.source_kind = ''code_repo'' and v_surface.publish_target = ''qorpera_edge''))\n'],
		array['public.qorpera_step_surface_history(uuid,text)', '1', v_asks, 'v_surface.applies_directly'],
		array['public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)', '2',
			v_asks, v_work],
		array['public.qorpera_surface_fail_reconciliation(uuid,text,uuid)', '1',
$old$			and exists (
				select 1 from public.qorpera_surfaces sf
				where sf.id = v_rec.surface_id
					and public.qorpera_surface_is_direct_apply(sf.archetype, sf.source_kind, sf.surface_kind, sf.slug, sf.icon)
			)$old$, '			and s.applies_directly'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)', '1',
$old$						from public.qorpera_surfaces sf
						where sf.id = v_expired_job.surface_id
							and public.qorpera_surface_is_direct_apply(sf.archetype, sf.source_kind, sf.surface_kind, sf.slug, sf.icon)$old$,
$new$						from public.qorpera_surface_sessions as author
						where author.id = v_expired_job.session_id and author.applies_directly$new$],
		array['public.qorpera_surface_history_json(public.qorpera_surfaces)', '1',
$old$	if not public.qorpera_surface_is_direct_apply(
		p_surface.archetype, p_surface.source_kind, p_surface.surface_kind, p_surface.slug, p_surface.icon
	) then$old$, '	if not p_surface.applies_directly then'],
		array['public.qorpera_surface_summary_json(public.qorpera_surfaces)', '1',
			'public.qorpera_surface_is_direct_apply(p_surface.archetype, p_surface.source_kind, p_surface.surface_kind, p_surface.slug, p_surface.icon)',
$new$p_surface.applies_directly and not exists (
			select 1 from public.qorpera_surface_sessions as session
			join public.qorpera_surface_changes as change on change.session_id = session.id and change.status in ('staged', 'conflicted')
			where session.surface_id = p_surface.id and not session.applies_directly and session.mission_id is null
				and not session.is_internal)$new$],
		array['public.qorpera_surface_summary_json(public.qorpera_surfaces)', '1',
			'''autoPublish'', p_surface.auto_publish,',
			'''autoPublish'', p_surface.auto_publish'
			' or (p_surface.applies_directly and p_surface.source_kind = ''code_repo'' and p_surface.publish_target = ''qorpera_edge''),'
			' ''autoPublishFixed'', p_surface.applies_directly and p_surface.source_kind = ''code_repo'''
			' and p_surface.publish_target = ''qorpera_edge'','],
		array['public.qorpera_surface_approved_sessions(uuid,timestamptz)', '1',
$old$not public.qorpera_surface_is_direct_apply(surface.archetype, surface.source_kind, surface.surface_kind,
			surface.slug, surface.icon)$old$, 'not (session.applies_directly and surface.applies_directly)'],
		array['public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)', '1',
			'surface_kind = coalesce(excluded.surface_kind, public.qorpera_surfaces.surface_kind)',
			'surface_kind = case when btrim(coalesce(p_kind, '''')) = '''' then public.qorpera_surfaces.surface_kind else excluded.surface_kind end'],
		array['public.qorpera_propose_surface(uuid,text,text,text,text,text,text,text,text,text,text,text,text,boolean,boolean,text,text)', '1',
			'or p_kind = ''identity''', 'or coalesce(p_kind, '''') = ''identity'''],
		array['public.qorpera_mission_json(public.qorpera_missions,text)', '1',
			'''autoPublish'', sf.auto_publish,', '''autoPublish'', sf.auto_publish'
			' or (sf.applies_directly and sf.source_kind = ''code_repo'' and sf.publish_target = ''qorpera_edge''),'],
		array['public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)', '1',
			E'\t\t''missionId'', v_session.mission_id,\n',
			E'\t\t''missionId'', v_session.mission_id,\n'
			'\t\t''appliesDirectly'', v_session.applies_directly and v_surface.applies_directly,\n']];
	v_before jsonb;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		select to_jsonb(p) - 'prosrc' into v_before from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure;
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][3], ''))) / length(v_patches[v_i][3]);
		if v_count <> v_patches[v_i][2]::integer then
			raise exception '20261001007000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][3], v_patches[v_i][4]);
		if v_before is distinct from (select to_jsonb(p) - 'prosrc' from pg_proc as p where p.oid = v_patches[v_i][1]::regprocedure) then
			raise exception '20261001007000 changed more than the body of %', v_patches[v_i][1]; end if;
	end loop;
end $$;
