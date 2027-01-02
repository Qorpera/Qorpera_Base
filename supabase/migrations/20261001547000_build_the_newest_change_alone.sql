set local lock_timeout = '3s';

create or replace function public.qorpera_surface_enqueue_speculative_preview(p_surface_id uuid, p_session_id uuid, p_change_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_ids uuid[] := '{}';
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
		select coalesce(array_agg(own.id order by own.created_at, own.seq, own.id), '{}'::uuid[]) into v_ids
		from (
			select change.*, row_number() over (partition by change.option_group_key order by change.seq, change.id) as place
			from public.qorpera_surface_changes as change
			where change.session_id = p_session_id and change.kind = 'git_range' and change.status in ('staged', 'conflicted')
		) as own
		where own.option_group_key is null or own.place = 1;
		if v_change.option_group_key is not null and not v_change.id = any(v_ids) then return; end if;
	end if;
	v_preview := public.qorpera_surface_upsert_preview(v_surface, v_surface.live_head_sha, v_ids,
		case when v_session.exploration_id is not null then p_session_id end);
	update public.qorpera_surface_previews
	set focus_session_id = p_session_id,
		requested_by_user_id = coalesce(requested_by_user_id, v_session.created_by_user_id, v_surface.created_by_user_id)
	where id = v_preview.id;
end $$;
drop function public.qorpera_surface_change_misfits(public.qorpera_surface_changes, text);

-- WHY: combining the work of several sessions costs somebody's plan, and a member who only looks at them together has not asked for it. So it is held like one nobody pays for, until somebody presses.
create function public.qorpera_surface_hold_unasked_repair(p_preview public.qorpera_surface_previews, p_paths text[])
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_key jsonb;
begin
	if cardinality(public.qorpera_surface_preview_authors(p_preview)) < 2 then return false; end if;
	select * into v_surface from public.qorpera_surfaces where id = p_preview.surface_id;
	v_key := public.qorpera_surface_reconciliation_key(v_surface, p_preview.selected_change_ids);
	if v_key is null then return true; end if;
	if exists (select 1 from public.qorpera_surface_reconciliations as asked where asked.surface_id = p_preview.surface_id
		and (asked.status in ('queued', 'running') and asked.selected_change_ids @> p_preview.selected_change_ids and asked.selected_change_ids <@ p_preview.selected_change_ids
			or asked.status = 'ready' and asked.composition_key = v_key ->> 'compositionKey' and asked.expires_at > clock_timestamp())) then
		return false;
	end if;
	if not exists (select 1 from public.qorpera_surface_reconciliations as failed where failed.surface_id = p_preview.surface_id
		and failed.composition_key = v_key ->> 'compositionKey' and failed.expires_at > clock_timestamp()) then
		perform public.qorpera_surface_hold_unpaid_repair(p_preview.surface_id, p_preview.selected_change_ids, p_paths);
		update public.qorpera_surface_reconciliations set error_detail = 'These changes overlap. Combine them to go on.'
		where surface_id = p_preview.surface_id and composition_key = v_key ->> 'compositionKey' and status = 'failed';
	end if;
	return true;
end $$;
revoke all on function public.qorpera_surface_hold_unasked_repair(public.qorpera_surface_previews, text[])
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_function constant regprocedure := 'public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure;
	v_edits constant text[][] := array[
		array[$old$	v_refused boolean := false;
$old$, $new$	v_refused boolean := false;
	v_unasked boolean;
$new$],
		array[$old$		begin
			v_rec := public.qorpera_surface_enqueue_silent_reconciliation($old$, $new$		v_unasked := public.qorpera_surface_hold_unasked_repair(v_row, v_conflict_paths);
		begin
			if v_unasked then raise exception 'These changes overlap. Combine them to go on.' using errcode = 'QSR02'; end if;
			v_rec := public.qorpera_surface_enqueue_silent_reconciliation($new$]];
	v_definition text := pg_catalog.pg_get_functiondef(v_function);
begin
	for v_i in 1 .. array_length(v_edits, 1) loop
		if length(v_definition) - length(replace(v_definition, v_edits[v_i][1], '')) <> length(v_edits[v_i][1]) then
			raise exception '20261001547000: % has changed', v_function; end if;
		v_definition := replace(v_definition, v_edits[v_i][1], v_edits[v_i][2]);
	end loop;
	execute v_definition;
end $do$;
