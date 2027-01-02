-- A preview that was built and does not open. What the work itself is to blame for goes back to its thread, once for each
-- version. What is not stays where it is: the card says that nobody can open it, and until somebody can, nobody says yes to it.

do $$
begin
	if to_regprocedure('public.qorpera_thread_preview_without_database(public.qorpera_thread_hand_ins)') is null then
		raise exception '20261001539000 stands on 20261001536000' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_cannot_open(public.qorpera_thread_hand_ins)') is not null then
		raise exception '20261001539000_a_preview_that_does_not_open is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_surface_previews add column does_not_open text check (does_not_open in ('does_not_start', 'our_server', 'unknown'));
comment on column public.qorpera_surface_previews.does_not_open is
	'Why the preview of a thread''s hand-in failed after it was built: the work does not start, our own server could not start it, or nobody knows. Counts only while the preview stands as failed.';
alter table public.qorpera_thread_hand_ins add column does_not_start text;
comment on column public.qorpera_thread_hand_ins.does_not_start is 'The commit that came back to the thread because its preview does not start. The same one does not come back for it again.';

create function public.qorpera_surface_preview_does_not_open(p_error text)
returns text language sql immutable set search_path = '' as $$
	select case when first.line = 'APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED' then 'does_not_start'
		when first.line ~ '^(APP_HOST_NOT_AVAILABLE$|APP_SECRETS_BROKER_UNAVAILABLE|COMPANY_DATA_DIRECT_LOGIN_|APP_IMAGE_DIGEST_MISSING|APP_IMAGE_REF_INVALID)' then 'our_server'
		when first.line not in ('PREVIEW_BUILD_FAILED', 'PREVIEW_BUILD_TOO_LARGE') then 'unknown' end
	from (select split_part(coalesce(p_error, ''), E'\n', 1) as line) as first
$$;

-- WHY: a hand-in keeps the time of its first version, so a time does not tell which one a preview shows. Its key holds the very commits.
create function public.qorpera_surface_preview_shows_now(p_preview public.qorpera_surface_previews)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_preview.composition_key = public.qorpera_surface_preview_composition_key(p_preview.surface_id, nullif(p_preview.base_sha, repeat('0', 40)), p_preview.selected_change_ids, p_preview.exploration_session_id)
$$;

create function public.qorpera_thread_cannot_open(p_hand_in public.qorpera_thread_hand_ins)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_strip_nulls(jsonb_build_object('kind', preview.does_not_open, 'saw', case preview.does_not_open when 'does_not_start' then nullif(btrim(split_part(preview.error_detail, E'\n', 2)), '') end, 'since', public.qorpera_thread_time(preview.updated_at)))
	from public.qorpera_surface_previews as preview where preview.surface_id = p_hand_in.surface_id and p_hand_in.change_id = any (preview.selected_change_ids) and public.qorpera_surface_preview_shows_now(preview)
		and p_hand_in.state in ('trying', 'waiting') and preview.status = 'failed' and preview.does_not_open is not null
		and not exists (select 1 from public.qorpera_surface_previews as seen where seen.surface_id = p_hand_in.surface_id and p_hand_in.change_id = any (seen.selected_change_ids) and seen.status = 'ready' and public.qorpera_surface_preview_shows_now(seen))
	order by preview.updated_at desc limit 1
$$;

create function public.qorpera_thread_preview_failed(p_preview public.qorpera_surface_previews)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_kind constant text := public.qorpera_surface_preview_does_not_open(p_preview.error_detail);
	v_hand_in public.qorpera_thread_hand_ins%rowtype;
begin
	update public.qorpera_surface_previews set does_not_open = null where id = p_preview.id and does_not_open is not null;
	-- WHY: a preview with the work of several in it says nothing about one of them.
	if v_kind is null or cardinality(public.qorpera_surface_preview_authors(p_preview)) <> 1 or not public.qorpera_surface_preview_shows_now(p_preview) then return; end if;
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.surface_id = p_preview.surface_id and hand_in.change_id = any (p_preview.selected_change_ids);
	if not found then return; end if;
	perform 1 from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id for update;
	perform public.qorpera_threads_held(p_preview.profile_id, v_hand_in.thread_id);
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_hand_in.id and hand_in.state in ('trying', 'waiting');
	if not found then return; end if;
	update public.qorpera_surface_previews set does_not_open = v_kind where id = p_preview.id;
	if v_kind <> 'does_not_start' or v_hand_in.does_not_start is not distinct from v_hand_in.head_sha then return; end if;
	update public.qorpera_thread_hand_ins set does_not_start = head_sha where id = v_hand_in.id;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (p_preview.profile_id, v_hand_in.session_id, 'system',
		left('Its preview was built and does not open, so nobody can see it. ' || coalesce(nullif(btrim(split_part(p_preview.error_detail, E'\n', 2)), ''), 'It does not start.') || ' Mend it and hand it in again.', 4000));
	update public.qorpera_surface_sessions set state = 'queued', updated_at = clock_timestamp() where id = v_hand_in.session_id and state in ('ready', 'needs_input');
end $$;

create function public.qorpera_thread_yes_needs_a_look(p_session_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_thread_hand_ins as hand_in where hand_in.session_id = p_session_id and public.qorpera_thread_cannot_open(hand_in) is not null) then
		raise exception 'Nobody has been able to open this yet, so nobody can say yes to it. Open it again to try.' using errcode = '55000'; end if;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)', E'\twhere id = p_preview_id\n\treturning * into v_row;\n',
			E'\twhere id = p_preview_id\n\treturning * into v_row;\n\tif p_status = ''failed'' then perform public.qorpera_thread_preview_failed(v_row); end if;\n'],
		array['public.qorpera_approve_session_all(uuid)', E'\tv_user_id := public.qorpera_assert_surface_member(v_session.profile_id, true);\n',
			E'\tv_user_id := public.qorpera_assert_surface_member(v_session.profile_id, true);\n\tperform public.qorpera_thread_yes_needs_a_look(v_session.id);\n'],
		array['public.qorpera_approve_surface_change(uuid,boolean)', E'\tif v_session.id is null then raise exception ''Surface session not found'' using errcode = ''P0002''; end if;\n',
			E'\tif v_session.id is null then raise exception ''Surface session not found'' using errcode = ''P0002''; end if;\n\tperform public.qorpera_thread_yes_needs_a_look(v_session.id);\n'],
		array['public.qorpera_thread_hand_in_keys(uuid)', E'''untried'', hand_in.untried, ', E'''untried'', hand_in.untried, ''cannotOpen'', public.qorpera_thread_cannot_open(hand_in), ']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001539000 does not know % any more', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

revoke all on function public.qorpera_surface_preview_does_not_open(text), public.qorpera_surface_preview_shows_now(public.qorpera_surface_previews), public.qorpera_thread_cannot_open(public.qorpera_thread_hand_ins), public.qorpera_thread_preview_failed(public.qorpera_surface_previews),
	public.qorpera_thread_yes_needs_a_look(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
