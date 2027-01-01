set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_hold_unpaid_repair(uuid,uuid[],text[])') is null
		or to_regprocedure('public.qorpera_surface_repair_needs_key(uuid[])') is null then
		raise exception '20261001522000 needs 20260930996000_claude_own_key'; end if;
end $$;

alter table public.qorpera_surface_previews
	add column focus_session_id uuid,
	add column stand_in_id uuid references public.qorpera_surface_previews(id) on delete set null;
create index qorpera_surface_previews_stand_in on public.qorpera_surface_previews(stand_in_id) where stand_in_id is not null;
comment on column public.qorpera_surface_previews.focus_session_id is
	'20261001522000: the session whose newly staged work this preview was made for. No foreign key: its check would wait for a '
	'session that is staging work, which in turn waits for this row.';
comment on column public.qorpera_surface_previews.stand_in_id is
	'20261001522000: the preview with less in it that is shown in place of this one, which could not be made.';

alter table public.qorpera_surface_changes
	add column clashes jsonb check (clashes is null or jsonb_typeof(clashes) = 'array');
comment on column public.qorpera_surface_changes.clashes is
	'20261001522000: what this change was found not to go together with: another waiting change, or main (change null). Each holds '
	'for the base and the heads it was found on.';

create function public.qorpera_surface_main_now(p_surface public.qorpera_surfaces)
returns text language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_website_preview_head(p_surface), p_surface.live_head_sha)
$$;

create function public.qorpera_surface_preview_authors(p_preview public.qorpera_surface_previews)
returns uuid[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(author.id order by author.id), '{}'::uuid[]) from (
		select change.session_id as id from public.qorpera_surface_changes as change
		where change.id = any(p_preview.selected_change_ids) and change.status in ('staged', 'conflicted', 'merging')
		union select p_preview.exploration_session_id where p_preview.exploration_session_id is not null
	) as author
$$;

create function public.qorpera_surface_preview_focus(p_preview public.qorpera_surface_previews)
returns uuid language sql stable security definer set search_path = '' as $$
	select coalesce(p_preview.exploration_session_id, (
		select change.session_id from public.qorpera_surface_changes as change
		where change.id = any(p_preview.selected_change_ids) and change.status in ('staged', 'conflicted')
		order by (change.session_id is not distinct from p_preview.focus_session_id) desc, change.created_at desc, change.seq desc, change.id desc
		limit 1))
$$;

create function public.qorpera_surface_preview_stand_in(p_preview public.qorpera_surface_previews)
returns public.qorpera_surface_previews language plpgsql stable security definer set search_path = '' as $$
declare v_row public.qorpera_surface_previews := p_preview; v_next public.qorpera_surface_previews;
begin
	if p_preview.stand_in_id is null or p_preview.status <> 'failed' then return null; end if;
	for v_step in 1 .. 64 loop
		exit when v_row.stand_in_id is null or v_row.status <> 'failed';
		select * into v_next from public.qorpera_surface_previews where id = v_row.stand_in_id;
		exit when v_next.id is null;
		v_row := v_next;
	end loop;
	if v_row.id = p_preview.id then return null; end if;
	return v_row;
end $$;

create function public.qorpera_surface_preview_as_shown(p_preview public.qorpera_surface_previews)
returns public.qorpera_surface_previews language plpgsql stable security definer set search_path = '' as $$
declare v_stand_in public.qorpera_surface_previews := public.qorpera_surface_preview_stand_in(p_preview);
begin
	if v_stand_in.status in ('composing', 'building', 'reconciling') and v_stand_in.expires_at > clock_timestamp() then
		p_preview.status := v_stand_in.status;
		p_preview.error_detail := null;
	end if;
	return p_preview;
end $$;

create or replace function public.qorpera_surface_preview_selected(p_preview_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	with recursive asked(id) as (
		select p_preview_id
		union
		select shorter.id from asked join public.qorpera_surface_previews as shorter on shorter.stand_in_id = asked.id
	)
	select exists (
		select 1
		from public.qorpera_surface_previews p
		join public.qorpera_surfaces surf on surf.id = p.surface_id
		left join public.qorpera_member_surface_state ms on ms.surface_id = p.surface_id
		where p.id in (select asked.id from asked)
			and (
				(
					cardinality(p.selected_change_ids) = 0 and p.exploration_session_id is null
					and public.qorpera_website_preview_head(surf) is not null
					and p.base_sha in (public.qorpera_website_preview_head(surf), (public.qorpera_website_deployed(surf)).commit_sha)
					and p.composition_key = public.qorpera_surface_preview_composition_key(surf.id, p.base_sha, '{}', null)
				) or
				(
					(cardinality(coalesce(ms.toggled_change_ids, '{}'::uuid[])) > 0 or ms.active_exploration_session_id is not null)
					and p.composition_key = public.qorpera_surface_preview_composition_key(
						surf.id, coalesce(public.qorpera_website_preview_head(surf), surf.live_head_sha), coalesce(ms.toggled_change_ids, '{}'::uuid[]), ms.active_exploration_session_id
					)
				)
				or exists (
					select 1
					from unnest(coalesce(ms.compare_session_ids, '{}'::uuid[])) as csid
					where cardinality(coalesce(ms.compare_session_ids, '{}'::uuid[])) >= 2
						and p.composition_key = public.qorpera_surface_preview_composition_key(
							surf.id, coalesce(public.qorpera_website_preview_head(surf), surf.live_head_sha), coalesce(ms.toggled_change_ids, '{}'::uuid[]), csid
						)
				)
			)
	)
$$;

create function public.qorpera_surface_preview_left_out(p_all uuid[], p_shown uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('sessionId', session.id, 'title', session.title) order by session.created_at, session.id), '[]'::jsonb)
	from public.qorpera_surface_sessions as session
	where session.id in (select change.session_id from public.qorpera_surface_changes as change
			where change.id = any(p_all) and change.id <> all(p_shown) and change.status in ('staged', 'conflicted', 'merging'))
$$;

create or replace function public.qorpera_surface_preview_kept_frame(
	p_preview public.qorpera_surface_previews, p_user_id uuid, p_site public.qorpera_company_sites
) returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object(
		'previewId', kept.id,
		'doorActionUrl', 'https://' || public.qorpera_surface_preview_slot_host(p_site.slug, 0) || '/__qorpera/member',
		'memberPass', null
	) || case when kept.stands_in then jsonb_build_object('leftOut',
		public.qorpera_surface_preview_left_out(p_preview.selected_change_ids, kept.selected_change_ids)) else '{}'::jsonb end
	from (
		select stand_in.id, stand_in.selected_change_ids, stand_in.updated_at, true as stands_in
		from public.qorpera_surface_preview_stand_in(p_preview) as stand_in
		where stand_in.status = 'ready' and stand_in.expires_at > clock_timestamp()
		union all
		select earlier.id, earlier.selected_change_ids, earlier.updated_at, false
		from public.qorpera_surface_previews as earlier
		where earlier.surface_id = p_preview.surface_id and earlier.id <> p_preview.id
			and earlier.status = 'ready' and earlier.expires_at > clock_timestamp()
			and earlier.requested_by_user_id = p_user_id
	) as kept
	where p_preview.status = 'failed' and p_site.id is not null
	order by kept.stands_in desc, kept.updated_at desc, kept.id
	limit 1
$$;

create function public.qorpera_surface_preview_leave_out(p_preview public.qorpera_surface_previews, p_sessions uuid[])
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_focus uuid := public.qorpera_surface_preview_focus(p_preview); v_rest uuid[];
	v_next public.qorpera_surface_previews%rowtype;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_preview.surface_id;
	if v_surface.status is distinct from 'active' or v_focus is null then return null; end if;
	select coalesce(array_agg(change.id order by change.created_at, change.seq, change.id), '{}'::uuid[]) into v_rest
	from public.qorpera_surface_changes as change
	where change.id = any(p_preview.selected_change_ids) and change.status in ('staged', 'conflicted')
		and case when p_sessions is null then change.session_id = v_focus else change.session_id <> all(p_sessions) end;
	if cardinality(v_rest) >= cardinality(p_preview.selected_change_ids)
		or (cardinality(v_rest) = 0 and p_preview.exploration_session_id is null) then return null; end if;
	v_next := public.qorpera_surface_upsert_preview(v_surface, public.qorpera_surface_main_now(v_surface), v_rest, p_preview.exploration_session_id);
	update public.qorpera_surface_previews
	set focus_session_id = v_focus, requested_by_user_id = coalesce(requested_by_user_id, p_preview.requested_by_user_id)
	where id = v_next.id;
	return v_next.id;
end $$;

create function public.qorpera_surface_note_clash(p_change_id uuid, p_other_id uuid, p_base text, p_paths text[])
returns void language plpgsql security definer set search_path = '' as $$
begin
	perform 1 from public.qorpera_surface_changes as change
	where change.id = p_change_id and change.status in ('staged', 'conflicted') for no key update skip locked;
	if not found then return; end if;
	update public.qorpera_surface_changes as change
	set clashes = (
		select coalesce(jsonb_agg(earlier), '[]'::jsonb) from jsonb_array_elements(coalesce(change.clashes, '[]'::jsonb)) as earlier
		where earlier ->> 'base' = p_base and earlier ->> 'head' = change.head_sha and earlier ->> 'change' is distinct from p_other_id::text
	) || jsonb_build_array(jsonb_build_object('change', p_other_id, 'base', p_base, 'head', change.head_sha,
		'otherHead', (select other.head_sha from public.qorpera_surface_changes as other where other.id = p_other_id),
		'paths', to_jsonb(coalesce(p_paths[1:20], '{}'::text[]))))
	where change.id = p_change_id;
end $$;

create function public.qorpera_surface_change_misfits(p_change public.qorpera_surface_changes, p_main text)
returns boolean language sql immutable set search_path = '' as $$
	select exists (select 1 from jsonb_array_elements(p_change.clashes) as clash
		where clash ->> 'change' is null and clash ->> 'base' = p_main and clash ->> 'head' = p_change.head_sha)
$$;

create function public.qorpera_surface_session_clashes(p_session public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('sessionId', found.session_id, 'title', found.title, 'paths', found.paths)
		order by found.session_id nulls first), '[]'::jsonb)
	from (
		select distinct on (other.session_id) other.session_id, other_session.title, clash -> 'paths' as paths
		from public.qorpera_surface_changes as change
		cross join lateral jsonb_array_elements(change.clashes) as clash
		join public.qorpera_surfaces as surface on surface.id = change.surface_id
		left join public.qorpera_surface_changes as other on other.id = (clash ->> 'change')::uuid
		left join public.qorpera_surface_sessions as other_session on other_session.id = other.session_id
		where change.session_id = p_session.id and change.status in ('staged', 'conflicted')
			and clash ->> 'head' = change.head_sha and clash ->> 'base' = public.qorpera_surface_main_now(surface)
			and (clash ->> 'change' is null or (other.status in ('staged', 'conflicted') and other.head_sha = clash ->> 'otherHead'))
			and not exists (select 1 from public.qorpera_surface_reconciliations as repair
				where repair.surface_id = change.surface_id and repair.status in ('queued', 'running', 'ready')
					and repair.expires_at > clock_timestamp()
					and repair.base_fingerprint = public.qorpera_surface_base_fingerprint(surface)
					and repair.selected_change_ids @> array_remove(array[change.id, other.id], null))
		order by other.session_id, change.seq desc
	) as found
$$;

create function public.qorpera_surface_preview_part(
	p_preview public.qorpera_surface_previews, p_report jsonb, p_paths text[], p_failed boolean, p_refused boolean
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_root text; v_paths text[]; v_tried uuid[]; v_last public.qorpera_surface_changes%rowtype; v_with uuid[] := '{}'; v_one uuid;
	v_leave uuid[];
begin
	select surface.folder_root into v_root from public.qorpera_surfaces as surface where surface.id = p_preview.surface_id;
	v_paths := public.qorpera_surface_normalize_paths(v_root, p_paths);
	if p_preview.exploration_session_id is null and jsonb_typeof(p_report -> 'changeIds') = 'array' then
		select array_agg(item.id::uuid order by item.place) into v_tried
		from jsonb_array_elements_text(p_report -> 'changeIds') with ordinality as item(id, place);
		select * into v_last from public.qorpera_surface_changes
		where id = v_tried[cardinality(v_tried)] and id = any(p_preview.selected_change_ids) and status in ('staged', 'conflicted');
	end if;
	if v_last.id is not null then
		select coalesce(array_agg(change.id order by change.id), '{}'::uuid[]) into v_with
		from public.qorpera_surface_changes as change
		where change.id = any(v_tried) and change.id = any(p_preview.selected_change_ids) and change.session_id <> v_last.session_id
			and change.status in ('staged', 'conflicted')
			and (cardinality(v_paths) = 0 or cardinality(change.affected_paths) = 0
				or public.qorpera_surface_normalize_paths(v_root, change.affected_paths) && v_paths);
		if cardinality(v_with) = 0 then
			perform public.qorpera_surface_note_clash(v_last.id, null, p_preview.base_sha, v_paths);
		end if;
		foreach v_one in array v_with loop
			perform public.qorpera_surface_note_clash(v_last.id, v_one, p_preview.base_sha, v_paths);
			perform public.qorpera_surface_note_clash(v_one, v_last.id, p_preview.base_sha, v_paths);
		end loop;
		if p_refused and cardinality(v_with) > 0 then
			begin
				perform public.qorpera_surface_repair_payer(p_preview.profile_id, v_with || v_last.id, null, false);
			exception when sqlstate 'QSR01' then
				perform public.qorpera_surface_note_unpaid_repair(v_with || v_last.id);
			end;
		end if;
		if v_last.session_id is distinct from public.qorpera_surface_preview_focus(p_preview) then
			v_leave := array[v_last.session_id];
		else
			select array_agg(distinct change.session_id) into v_leave
			from public.qorpera_surface_changes as change where change.id = any(v_with);
		end if;
	end if;
	if not p_failed then return null; end if;
	return public.qorpera_surface_preview_leave_out(p_preview, v_leave);
exception when others then
	raise warning 'qorpera_surface_preview_part: % (%)', sqlerrm, sqlstate;
	return null;
end $$;

create function public.qorpera_surface_preview_needs_stand_in()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_stand_in uuid;
begin
	if coalesce(new.error_detail, '') ~ '^(PREVIEW_BUILD_NO_|Superseded)' or cardinality(public.qorpera_surface_preview_authors(new)) < 2 then
		return null; end if;
	v_stand_in := public.qorpera_surface_preview_leave_out(new, null);
	if v_stand_in is not null then
		update public.qorpera_surface_previews set stand_in_id = v_stand_in where id = new.id and status = 'failed';
	end if;
	return null;
exception when others then
	raise warning 'qorpera_surface_preview_needs_stand_in: % (%)', sqlerrm, sqlstate;
	return null;
end $$;
create trigger qorpera_surface_preview_needs_stand_in after update of status on public.qorpera_surface_previews
for each row when (new.status = 'failed' and old.status <> 'failed' and new.stand_in_id is null)
execute function public.qorpera_surface_preview_needs_stand_in();

create function public.qorpera_surface_own_preview_failure(p_session public.qorpera_surface_sessions)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_preview public.qorpera_surface_previews%rowtype; v_clash jsonb;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_session.surface_id;
	select preview.* into v_preview
	from public.qorpera_surface_previews as preview
	where preview.surface_id = p_session.surface_id
		and preview.updated_at >= (
			select coalesce(max(message.created_at), p_session.created_at) from public.qorpera_surface_session_messages as message
			where message.session_id = p_session.id and message.author_kind in ('member', 'agent', 'system'))
		and case when preview.exploration_session_id is null then cardinality(preview.selected_change_ids) > 0
			else preview.exploration_session_id = p_session.id end
		and preview.selected_change_ids <@ array(select change.id from public.qorpera_surface_changes as change
			where change.session_id = p_session.id and change.status = 'staged')
		and preview.composition_key = public.qorpera_surface_preview_composition_key(preview.surface_id,
			public.qorpera_surface_main_now(v_surface), preview.selected_change_ids, preview.exploration_session_id)
	order by preview.updated_at desc, preview.id desc limit 1;
	if v_preview.status is null or v_preview.status not in ('failed', 'conflicted') then return null; end if;
	if v_preview.error_detail ~ '^(PREVIEW_BUILD_FAILED|PREVIEW_BUILD_TOO_LARGE|APP_HOST_DEPLOY_FAILED_(400|409|422))' then
		return public.qorpera_surface_utf8_left('Fix the preview before finishing. ' || v_preview.error_detail, 3800);
	end if;
	select clash into v_clash from jsonb_array_elements(public.qorpera_surface_session_clashes(p_session)) as clash
	where clash ->> 'sessionId' is null;
	if v_clash is null and v_preview.status <> 'conflicted' then return null; end if;
	return 'Your changes no longer fit main as it is now'
		|| coalesce(': ' || nullif(public.qorpera_surface_utf8_left(
			array_to_string(array(select jsonb_array_elements_text(v_clash -> 'paths')), ', '), 3000), ''), '')
		|| '. Bring your branch up to the current main, update your change with coding_record_change and finish again.';
end $$;

create or replace function public.qorpera_surface_note_unpaid_repair(p_change_ids uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare v_session record;
	v_note constant text := case when public.qorpera_surface_repair_needs_key(p_change_ids)
		then 'These changes overlap and were made on a member''s own Claude account, so nothing combines them by itself. '
		else 'These changes overlap and are paid for by different accounts, so nothing combines them by itself. ' end
		|| 'Combine them yourself to go on.';
begin
	for v_session in select session.id, session.profile_id from public.qorpera_surface_sessions as session
		where session.id in (select change.session_id
			from public.qorpera_surface_changes as change where change.id = any(p_change_ids))
		order by session.id for key share skip locked loop
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		select v_session.profile_id, v_session.id, 'system', v_note
		where not exists (select 1 from public.qorpera_surface_session_messages as earlier
			where earlier.session_id = v_session.id and earlier.author_kind = 'system' and earlier.body = v_note
				and earlier.created_at > clock_timestamp() - interval '1 hour');
	end loop;
exception when others then
	raise warning 'qorpera_surface_note_unpaid_repair: % (%)', sqlerrm, sqlstate;
end $$;

do $patch$
declare
	v_edit record;
	v_definition text;
begin
	for v_edit in select * from (values
		('public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)'::regprocedure,
			$old$				updated_at = v_now,
				status = case$old$,
			$new$				updated_at = v_now,
				stand_in_id = case when public.qorpera_surface_previews.status = 'failed' then null
					else public.qorpera_surface_previews.stand_in_id end,
				status = case$new$),
		('public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)'::regprocedure,
			$old$	delete from public.qorpera_surface_previews p
	where p.surface_id = p_surface.id
		and p.composition_key <> v_comp_key
		and p.expires_at <= v_now - interval '1 hour'
		and (p.status <> 'building' or p.lease_expires_at is null or p.lease_expires_at <= v_now);
$old$,
			$new$	delete from public.qorpera_surface_previews where id in (
		select p.id from public.qorpera_surface_previews p
		where p.surface_id = p_surface.id
			and p.composition_key <> v_comp_key
			and p.expires_at <= v_now - interval '1 hour'
			and (p.status <> 'building' or p.lease_expires_at is null or p.lease_expires_at <= v_now)
		for update skip locked);
$new$),
		('public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)'::regprocedure,
			$old$	update public.qorpera_surface_previews p
	set expires_at = v_now, updated_at = v_now
	where p.surface_id = p_surface.id
		and p.id <> v_row.id
		and p.status = 'composing'
		and p.expires_at > v_now
		and not public.qorpera_surface_preview_selected(p.id);
$old$,
			$new$	update public.qorpera_surface_previews
	set expires_at = v_now, updated_at = v_now
	where id in (
		select p.id from public.qorpera_surface_previews p
		where p.surface_id = p_surface.id
			and p.id <> v_row.id
			and p.status = 'composing'
			and p.expires_at > v_now
			and not public.qorpera_surface_preview_selected(p.id)
		for no key update skip locked);
$new$),
		('public.qorpera_surface_enqueue_speculative_preview(uuid,uuid,uuid)'::regprocedure,
			$old$			and not coalesce(s.is_internal, false)
	)$old$,
			$new$			and not coalesce(s.is_internal, false)
			and (ch.session_id = p_session_id or not public.qorpera_surface_change_misfits(ch, v_surface.live_head_sha))
	)$new$),
		('public.qorpera_surface_enqueue_speculative_preview(uuid,uuid,uuid)'::regprocedure,
			$old$	v_requester := coalesce(v_session.created_by_user_id, v_surface.created_by_user_id);$old$,
			$new$	update public.qorpera_surface_previews set focus_session_id = p_session_id
	where id = v_preview.id and focus_session_id is distinct from p_session_id;
	v_requester := coalesce(v_session.created_by_user_id, v_surface.created_by_user_id);$new$),
		('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
			$old$	v_next_error text := p_error_detail;
begin$old$,
			$new$	v_next_error text := p_error_detail;
	v_refused boolean := false;
	v_stand_in uuid;
begin$new$),
		('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
			$old$			if sqlstate = 'QSR01' then
				begin$old$,
			$new$			if sqlstate = 'QSR01' then
				v_refused := true;
				begin$new$),
		('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
			$old$			v_next_error := left('Preview reconciliation failed: ' || coalesce(nullif(btrim(sqlerrm), ''), 'unknown error'), 1000);
		end;$old$,
			$new$			v_next_error := left('Preview reconciliation failed: ' || coalesce(nullif(btrim(sqlerrm), ''), 'unknown error'), 1000);
		end;
		v_stand_in := public.qorpera_surface_preview_part(v_row, p_conflict_report, v_conflict_paths, v_next_status = 'failed', v_refused);$new$),
		('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
			$old$		error_detail = v_next_error,
$old$,
			$new$		error_detail = v_next_error,
		stand_in_id = v_stand_in,
$new$),
		('public.qorpera_surface_hold_unpaid_repair(uuid,uuid[],text[])'::regprocedure,
			$old$	perform public.qorpera_surface_note_unpaid_repair(p_change_ids);
$old$, ''),
		('public.qorpera_ensure_surface_reconciliation(uuid,uuid[],text[],boolean)'::regprocedure,
			$old$	exception when sqlstate 'QSR01' then
$old$,
			$new$	exception when sqlstate 'QSR01' then
		perform public.qorpera_surface_note_unpaid_repair(p_change_ids);
$new$),
		('public.qorpera_surface_update_rebased_changes(uuid,uuid,text,jsonb,uuid,text[])'::regprocedure,
			$old$		if v_surface.status = 'active' then
$old$,
			$new$		perform public.qorpera_surface_note_clash(p_conflicted_change_id, null, public.qorpera_surface_main_now(v_surface),
			public.qorpera_surface_normalize_paths(v_surface.folder_root, p_conflict_paths));
		if v_surface.status = 'active' then
$new$),
		('public.qorpera_surface_build_hand_back(uuid)'::regprocedure,
			$old$	where p.build_id = v_build.id and p.status = 'failed'
$old$,
			$new$	where p.build_id = v_build.id and p.status = 'failed' and cardinality(public.qorpera_surface_preview_authors(p)) < 2
$new$),
		('public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)'::regprocedure,
			$old$		v_preview := public.qorpera_surface_upsert_preview(v_surface, coalesce(v_website_head, v_surface.live_head_sha), v_toggled, p_exploration_session_id);
$old$,
			$new$		v_preview := public.qorpera_surface_preview_as_shown(public.qorpera_surface_upsert_preview(
			v_surface, coalesce(v_website_head, v_surface.live_head_sha), v_toggled, p_exploration_session_id));
$new$),
		('public.qorpera_get_surface_workspace(uuid)'::regprocedure,
			$old$		if v_site.id is not null and v_preview.id is not null and v_preview.status = 'ready' then
$old$,
			$new$		if v_member_state.preview_scope = 'explicit' then v_preview.stand_in_id := null; end if;
		v_preview := public.qorpera_surface_preview_as_shown(v_preview);
		if v_site.id is not null and v_preview.id is not null and v_preview.status = 'ready' then
$new$),
		('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
			$old$		'createdAt', p_session.created_at,
$old$,
			$new$		'clashes', public.qorpera_surface_session_clashes(p_session),
		'createdAt', p_session.created_at,
$new$),
		('public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
			$old$				where ch.session_id = v_session.id and ch.id = any(p.selected_change_ids)
			))
$old$,
			$new$				where ch.session_id = v_session.id and ch.id = any(p.selected_change_ids)
			))
		and not (p.status in ('failed', 'conflicted') and cardinality(public.qorpera_surface_preview_authors(p)) > 1)
$new$),
		('public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
			$old$		'changes', v_changes,
$old$,
			$new$		'changes', v_changes,
		'clashes', public.qorpera_surface_session_clashes(v_session),
$new$),
		('public.qorpera_surface_checks_failure(public.qorpera_surface_sessions)'::regprocedure,
			$old$	select * into v_preview
	from public.qorpera_surface_previews p
	where p.surface_id = p_session.surface_id and p.updated_at >= (
		select coalesce(max(m.created_at), p_session.created_at) from public.qorpera_surface_session_messages m
		where m.session_id = p_session.id and m.author_kind in ('member', 'agent', 'system')
	) and (p.exploration_session_id = p_session.id or exists (
		select 1 from public.qorpera_surface_changes ch
		where ch.session_id = p_session.id and ch.status = 'staged' and ch.id = any(p.selected_change_ids)
			and ch.created_at <= p.updated_at
	))
	order by p.updated_at desc, p.id desc limit 1;
	if v_preview.status in ('failed', 'conflicted') then
		return public.qorpera_surface_utf8_left('Fix the preview before finishing. ' || coalesce(v_preview.error_detail, ''), 3800);
	end if;
	return null;
$old$,
			$new$	return public.qorpera_surface_own_preview_failure(p_session);
$new$),
		('public.qorpera_surface_checks_failure(public.qorpera_surface_sessions)'::regprocedure,
			$old$declare
	v_preview public.qorpera_surface_previews%rowtype;
begin$old$, $new$begin$new$)) as edit(function, old, new) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001522000 anchor differs in %: %', v_edit.function, left(v_edit.old, 120); end if;
		execute replace(v_definition, v_edit.old, v_edit.new);
	end loop;
end $patch$;

create function public.qorpera_surface_finish_again()
returns integer language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_surface_sessions%rowtype; v_told public.qorpera_surface_build_handbacks%rowtype; v_change uuid;
	v_now timestamptz; v_count integer := 0;
	v_not_its_own constant text := 'PREVIEW_BUILD_FAILED|PREVIEW_BUILD_TOO_LARGE|APP_HOST_DEPLOY_FAILED_(400|409|422)';
begin
	for v_session in
		select session.* from public.qorpera_surface_sessions as session
		join public.qorpera_surfaces as surface on surface.id = session.surface_id
		where session.state in ('needs_input', 'failed') and not session.is_internal and session.verification_request_id is null
			and not session.closed_for_repository_switch and surface.status = 'active' and surface.source_kind = 'code_repo'
			and not public.qorpera_company_deleting(session.profile_id)
			and exists (select 1 from public.qorpera_runtime_workers as worker where worker.id = session.worker_id
				and worker.state <> 'active' and worker.sequence < 64)
		order by session.id for update of session skip locked
	loop
		select * into v_told from public.qorpera_surface_build_handbacks as handback
		where handback.session_id = v_session.id and handback.kind in ('verify', 'critic') and handback.state in ('delivered', 'capped')
		order by handback.created_at desc, handback.id desc limit 1;
		select change.id into v_change from public.qorpera_surface_changes as change
		where change.session_id = v_session.id and change.status = 'staged' order by change.seq desc, change.id desc limit 1;
		if v_told.id is null or v_change is null or v_told.kind <> 'verify' or v_told.followup !~ 'Fix the preview before finishing\.'
			or v_told.followup ~ v_not_its_own or (v_session.state = 'failed') <> (v_told.state = 'capped')
			or exists (select 1 from public.qorpera_surface_session_messages as message where message.session_id = v_session.id
				and message.author_kind = 'member' and message.created_at > v_told.created_at)
			or exists (select 1 from public.qorpera_surface_changes as change
				where change.session_id = v_session.id and change.status = 'conflicted')
			or v_session.checks_summary ->> 'status' = 'failed' then
			continue;
		end if;
		begin
			v_now := clock_timestamp();
			update public.qorpera_surface_build_handbacks
			set state = 'stale', fix_number = least(fix_number, 3), delivered_at = null, updated_at = v_now
			where session_id = v_session.id and kind = 'verify' and state in ('delivered', 'capped')
				and followup ~ 'Fix the preview before finishing\.' and followup !~ v_not_its_own;
			insert into public.qorpera_surface_build_handbacks(
				profile_id, surface_id, session_id, kind, state, fix_number, followup, queued_at, prior_state)
			values (v_session.profile_id, v_session.surface_id, v_session.id, 'verify', 'queued', 1,
				'The preview failed because of other waiting work, not because of yours. Your work is judged by itself now. Check it once more, '
				|| 'report that with coding_report_progress and finish with coding_finish. If you still need an answer to something else, ask again.',
				v_now, 'failed');
			insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
			values (v_session.profile_id, v_session.id, 'system',
				'The preview failed because of other waiting work. This work is judged by itself now and goes on.');
			update public.qorpera_surface_escalations set resolved_at = v_now
			where session_id = v_session.id and resolved_at is null and reason in ('needs_input', 'failed', 'verification_failed');
			update public.qorpera_surface_sessions
			set state = 'queued', pending_steer = false, question = null, closed_at = null, lease_expires_at = null, lease_token = null,
				wake_id = null, retry_count = 0, updated_at = v_now
			where id = v_session.id;
			perform public.qorpera_surface_enqueue_speculative_preview(v_session.surface_id, v_session.id, v_change);
			v_count := v_count + 1;
		exception when others then
			raise warning 'qorpera_surface_finish_again: % (%)', sqlerrm, sqlstate;
		end;
	end loop;
	return v_count;
end $$;
comment on function public.qorpera_surface_finish_again() is
	'20261001522000: run once by its migration. Sessions that stopped only because a preview of several sessions'' work failed go on.';

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_surface_main_now(public.qorpera_surfaces)',
		'public.qorpera_surface_preview_authors(public.qorpera_surface_previews)',
		'public.qorpera_surface_preview_focus(public.qorpera_surface_previews)',
		'public.qorpera_surface_preview_stand_in(public.qorpera_surface_previews)',
		'public.qorpera_surface_preview_as_shown(public.qorpera_surface_previews)',
		'public.qorpera_surface_preview_left_out(uuid[],uuid[])',
		'public.qorpera_surface_preview_leave_out(public.qorpera_surface_previews,uuid[])',
		'public.qorpera_surface_note_clash(uuid,uuid,text,text[])',
		'public.qorpera_surface_change_misfits(public.qorpera_surface_changes,text)',
		'public.qorpera_surface_session_clashes(public.qorpera_surface_sessions)',
		'public.qorpera_surface_preview_part(public.qorpera_surface_previews,jsonb,text[],boolean,boolean)',
		'public.qorpera_surface_preview_needs_stand_in()',
		'public.qorpera_surface_own_preview_failure(public.qorpera_surface_sessions)',
		'public.qorpera_surface_finish_again()'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_function);
	end loop;
end $$;

update public.qorpera_swarm_lessons set active = false, updated_at = clock_timestamp()
where active and source_kind = 'verification_failure' and lesson like 'Fix the preview before finishing.%'
	and lesson !~ 'PREVIEW_BUILD_FAILED|PREVIEW_BUILD_TOO_LARGE|APP_HOST_DEPLOY_FAILED_(400|409|422)';

do $$ begin
	perform public.qorpera_surface_finish_again();
exception when others then
	raise warning '20261001522000 sessions that had stopped: % (%)', sqlerrm, sqlstate;
end $$;
