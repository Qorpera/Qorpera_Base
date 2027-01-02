set local lock_timeout = '3s';

-- WHY: a change that shares a file with a waiting one it was built on cannot be put on main without it. That says nothing about main, and no agent should fit it in because somebody looks.
create function public.qorpera_surface_switched_off_bases(p_surface_id uuid, p_change_ids uuid[])
returns uuid[] language sql stable security definer set search_path = '' as $$
	with recursive open_change as (
		select change.id, change.session_id, change.depends_on_change_ids as needs,
			coalesce(change.depends_on_change_ids, '{}'::uuid[]) || coalesce(change.preview_base_change_ids, '{}'::uuid[]) as bases,
			public.qorpera_surface_normalize_paths(surface.folder_root, change.affected_paths) as paths
		from public.qorpera_surface_changes as change join public.qorpera_surfaces as surface on surface.id = change.surface_id
		where change.surface_id = p_surface_id and change.status in ('staged', 'conflicted')
	), below(top, id) as (
		select shown.id, base.id from open_change as shown cross join lateral unnest(shown.bases) as base(id) where shown.id = any(p_change_ids)
		union
		select below.top, base.id from below join open_change as lower on lower.id = below.id cross join lateral unnest(lower.bases) as base(id)
	)
	select coalesce(array_agg(distinct base.id), '{}'::uuid[])
	from below join open_change as top on top.id = below.top join open_change as base on base.id = below.id
	where not base.id = any(p_change_ids) and base.session_id <> top.session_id
		and (base.id = any(top.needs) or coalesce(cardinality(top.paths), 0) = 0 or coalesce(cardinality(base.paths), 0) = 0 or top.paths && base.paths)
$$;

create or replace function public.qorpera_surface_enqueue_speculative_preview(p_surface_id uuid, p_session_id uuid, p_change_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_ids uuid[] := '{}';
	v_bases uuid[];
	v_preview public.qorpera_surface_previews%rowtype;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	v_surface.live_head_sha := coalesce(public.qorpera_website_preview_head(v_surface), v_surface.live_head_sha);
	if v_surface.id is null or v_surface.source_kind <> 'code_repo' or v_surface.status <> 'active' or v_surface.site_id is null
		or nullif(btrim(coalesce(v_surface.live_head_sha, '')), '') is null
		or public.qorpera_company_deleting(v_surface.profile_id)
		or public.qorpera_company_coding_at_zero(v_surface.profile_id, clock_timestamp()) then
		return;
	end if;
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id and surface_id = p_surface_id;
	if v_session.id is null or coalesce(v_session.is_internal, false) or v_session.state = 'discarded' then return; end if;
	select * into v_change from public.qorpera_surface_changes
	where id = p_change_id and surface_id = p_surface_id and session_id = p_session_id;
	if v_change.id is null or v_change.kind <> 'git_range' or v_change.status <> 'staged' then return; end if;
	if v_session.exploration_id is null then
		select coalesce(array_agg(own.id), '{}'::uuid[]) into v_ids
		from (
			select change.*, row_number() over (partition by change.option_group_key order by change.seq, change.id) as place
			from public.qorpera_surface_changes as change
			where change.session_id = p_session_id and change.kind = 'git_range' and change.status in ('staged', 'conflicted')
		) as own
		where own.option_group_key is null or own.place = 1;
		if v_change.option_group_key is not null and not v_change.id = any(v_ids) then return; end if;
		loop
			v_bases := public.qorpera_surface_switched_off_bases(p_surface_id, v_ids);
			exit when cardinality(v_bases) = 0;
			v_ids := v_ids || v_bases;
		end loop;
		select array_agg(change.id order by change.created_at, change.seq, change.id) into v_ids
		from public.qorpera_surface_changes as change where change.id = any(v_ids);
	end if;
	v_preview := public.qorpera_surface_upsert_preview(v_surface, v_surface.live_head_sha, v_ids,
		case when v_session.exploration_id is not null then p_session_id end);
	update public.qorpera_surface_previews
	set focus_session_id = p_session_id,
		requested_by_user_id = coalesce(requested_by_user_id, v_session.created_by_user_id, v_surface.created_by_user_id)
	where id = v_preview.id;
end $$;
-- WHY: qorpera_surface_change_misfits stays, though nothing here asks it any more: the agent threads' trigger on a change's clashes does.

create function public.qorpera_surface_hold_unasked_repair(p_surface_id uuid, p_change_ids uuid[], p_conflict_paths text[])
returns public.qorpera_surface_reconciliations language plpgsql security definer set search_path = '' as $$
declare v_held public.qorpera_surface_reconciliations%rowtype := public.qorpera_surface_hold_unpaid_repair(p_surface_id, p_change_ids, p_conflict_paths);
begin
	update public.qorpera_surface_reconciliations set error_detail = 'These changes overlap. Combine them to go on.'
	where id = v_held.id and status = 'failed' returning * into v_held;
	return v_held;
end $$;
revoke all on function public.qorpera_surface_hold_unasked_repair(uuid, uuid[], text[]), public.qorpera_surface_switched_off_bases(uuid, uuid[])
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_edit record;
	v_definition text;
begin
	for v_edit in select * from (values
		-- WHY: the one way into combining, so the rule stands here and not at each of its callers: what puts together the work of two or more sessions starts only when a person presses for it or has said yes to it.
		('public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean,boolean,uuid)'::regprocedure,
			$old$	if v_follows.claude_binding_id is not null then
$old$,
			$new$	if not v_in_person and not v_auto_approve and not coalesce((v_follows.origin_ref ->> 'inPerson')::boolean, false)
		and not exists (select 1 from public.qorpera_surface_reconciliations as asked where asked.session_id = v_follows.id and asked.auto_approve_after) then
		if (select count(distinct change.session_id) from public.qorpera_surface_changes as change where change.id = any(v_ordered_ids)) > 1 then
			raise exception 'These changes overlap. Combine them to go on.' using errcode = 'QSR02';
		elsif v_surface.source_kind = 'code_repo' and cardinality(public.qorpera_surface_switched_off_bases(p_surface_id, v_ordered_ids)) > 0 then
			raise exception 'It builds on another change that waits. Look at them together.' using errcode = 'QSR03';
		end if;
	end if;
	if v_follows.claude_binding_id is not null then
$new$),
		('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
			$old$			if sqlstate = 'QSR01' then
				v_refused := true;$old$,
			$new$			if sqlstate = 'QSR02' then
				begin
					perform public.qorpera_surface_hold_unasked_repair(v_row.surface_id, v_row.selected_change_ids, v_conflict_paths);
				exception when others then
					null;
				end;
			elsif sqlstate = 'QSR01' then
				v_refused := true;$new$),
		('public.qorpera_ensure_surface_reconciliation(uuid,uuid[],text[],boolean)'::regprocedure,
			$old$	exception when sqlstate 'QSR01' then$old$,
			$new$	exception when sqlstate 'QSR02' then
		v_rec := public.qorpera_surface_hold_unasked_repair(p_surface_id, p_change_ids, p_conflict_paths);
	when sqlstate 'QSR01' then$new$),
		('public.qorpera_surface_note_clash(uuid,uuid,text,text[])'::regprocedure,
			$old$begin
$old$,
			$new$begin
	if p_other_id is null and exists (select 1 from public.qorpera_surface_changes as change
		where change.id = p_change_id and cardinality(public.qorpera_surface_switched_off_bases(change.surface_id, array[change.id])) > 0) then
		return;
	end if;
$new$)
	) as edit(function, before, after) loop
		v_definition := pg_catalog.pg_get_functiondef(v_edit.function);
		if length(v_definition) - length(replace(v_definition, v_edit.before, '')) <> length(v_edit.before) then
			raise exception '20261001547000: % has changed', v_edit.function; end if;
		execute replace(v_definition, v_edit.before, v_edit.after);
	end loop;
end $do$;
