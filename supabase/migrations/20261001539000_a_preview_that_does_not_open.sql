do $$
begin
	if to_regprocedure('public.qorpera_thread_preview_without_database(public.qorpera_thread_hand_ins)') is null then
		raise exception '20261001539000 stands on 20261001536000' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_cannot_open(public.qorpera_thread_hand_ins)') is not null then
		raise exception '20261001539000_a_preview_that_does_not_open is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_surface_previews add column does_not_open text check (does_not_open in ('does_not_start', 'no_hours', 'no_machine', 'our_upload', 'our_server', 'unknown'));
comment on column public.qorpera_surface_previews.does_not_open is
	'Why nobody can open the preview of a thread''s hand-in: the work does not start, the company has no computer hours left, no machine could be had, our own servers could not take or start it, or nobody knows. Counts only while the preview stands as failed.';
alter table public.qorpera_thread_hand_ins add column does_not_start text, add column versions_not_started integer not null default 0;
comment on column public.qorpera_thread_hand_ins.does_not_start is 'The commit that came back to the thread because its preview does not start. The same one does not come back for it again.';
comment on column public.qorpera_thread_hand_ins.versions_not_started is 'How many versions in a row did not start.';

-- WHY: a failed build and work that does not go together with main have ways back of their own. Only when our own servers could not read or take what was built, or nobody was told why it was refused, is the build not to blame, and that stands inside its words.
create function public.qorpera_surface_preview_does_not_open(p_error text)
returns text language sql immutable set search_path = '' as $$
	select case when first.line = 'APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED' then 'does_not_start'
		when first.line = 'PREVIEW_BUILD_FAILED' and p_error ~ '\[code=PREVIEW_(SCAN|EDGE|BLOB_STREAM)_' then 'our_upload'
		when first.line = 'PREVIEW_BUILD_FAILED' and p_error like '%The built preview could not be registered: %' and p_error !~ 'registered: (SITE_CONTAINS_CREDENTIAL_INPUTS|Surface site deployment input is invalid)' then 'unknown'
		when first.line ~ '^(PREVIEW_BUILD_FAILED|PREVIEW_BUILD_TOO_LARGE|Reconciliation failed|Preview reconciliation failed|Superseded)' then null
		when first.line = 'PREVIEW_BUILD_NO_HOURS' then 'no_hours'
		when first.line in ('PREVIEW_BUILD_NO_MACHINE', 'Preview worker lease expired repeatedly') then 'no_machine'
		when first.line ~ '^(APP_HOST_NOT_AVAILABLE$|APP_SECRETS_BROKER_UNAVAILABLE|COMPANY_DATA_DIRECT_LOGIN_|APP_IMAGE_DIGEST_MISSING|APP_IMAGE_REF_INVALID)' then 'our_server'
		else 'unknown' end
	from (select split_part(p_error, E'\n', 1) as line) as first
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

create function public.qorpera_thread_cannot_open_says(p_session_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select 'Nobody can say yes to this yet, because nobody has been able to open it. ' || case cannot.open ->> 'kind'
		when 'does_not_start' then coalesce(cannot.open ->> 'saw', 'It does not start.') || ' Its agent has been told.'
		when 'no_hours' then 'The company has no computer hours left, and putting it live needs them as well. Once there are hours again, open it again.'
		when 'no_machine' then 'No machine could be had for it, and putting it live needs one as well. Open it again in a while.'
		when 'our_upload' then 'Our own server could not take it, and putting it live goes the same way. That is not the work''s fault. Open it again in a while.'
		when 'our_server' then 'Our own server could not start it. That is not the work''s fault. Open it again in a while.'
		else 'Nobody knows why yet. Open it again to try.' end
	from public.qorpera_thread_hand_ins as hand_in cross join lateral (select public.qorpera_thread_cannot_open(hand_in) as open) as cannot where hand_in.session_id = p_session_id and cannot.open is not null
$$;

create function public.qorpera_thread_preview_marked()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_kind constant text := public.qorpera_surface_preview_does_not_open(new.error_detail); v_session uuid;
begin
	if new.does_not_open is not null then update public.qorpera_surface_previews set does_not_open = null where id = new.id; end if;
	select hand_in.session_id into v_session from public.qorpera_thread_hand_ins as hand_in where hand_in.surface_id = new.surface_id and hand_in.change_id = any (new.selected_change_ids) limit 1;
	-- WHY: a preview with the work of several in it says nothing about one of them.
	if not found or v_kind is null or cardinality(public.qorpera_surface_preview_authors(new)) <> 1 then return null; end if;
	-- WHY: whoever settles a build may still lock other sessions, so the threads are locked only at the commit, and this session before them.
	if v_kind = 'does_not_start' then perform 1 from public.qorpera_surface_sessions as session where session.id = v_session for update; end if;
	update public.qorpera_surface_previews set does_not_open = v_kind where id = new.id;
	return null;
end $$;
-- WHY: a preview is given up in several places, and each of them only sets this status.
create trigger qorpera_thread_preview_marked after update of status on public.qorpera_surface_previews
	for each row when (new.status = 'failed' and old.status <> 'failed') execute function public.qorpera_thread_preview_marked();

create function public.qorpera_thread_preview_told()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_hand_in public.qorpera_thread_hand_ins%rowtype; v_saw constant text := coalesce(nullif(btrim(split_part(new.error_detail, E'\n', 2)), ''), 'It does not start.');
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.surface_id = new.surface_id and hand_in.change_id = any (new.selected_change_ids) and (new.status = 'failed' or hand_in.versions_not_started > 0) limit 1;
	if not found then return null; end if;
	perform public.qorpera_threads_held(new.profile_id, v_hand_in.thread_id);
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_hand_in.id and hand_in.state in ('trying', 'waiting');
	if not found or not public.qorpera_surface_preview_shows_now(new) then return null; end if;
	if new.status = 'ready' then
		update public.qorpera_thread_hand_ins set versions_not_started = 0 where id = v_hand_in.id;
		return null;
	end if;
	if v_hand_in.does_not_start is not distinct from v_hand_in.head_sha then return null; end if;
	update public.qorpera_thread_hand_ins set does_not_start = head_sha, versions_not_started = (versions_not_started + 1) % 3 where id = v_hand_in.id;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (new.profile_id, v_hand_in.session_id, 'system',
		left('Its preview was built and does not open, so nobody can see it. ' || v_saw || ' Mend it and hand it in again.', 4000));
	update public.qorpera_surface_sessions set state = 'queued', updated_at = clock_timestamp() where id = v_hand_in.session_id and state in ('ready', 'needs_input');
	if v_hand_in.versions_not_started = 2 then
		perform public.qorpera_thread_goes_back(v_hand_in.thread_id, 'Three versions in a row of "' || v_hand_in.title || '" were built and do not start. The last time: ' || v_saw, false, clock_timestamp());
	end if;
	return null;
end $$;
create constraint trigger qorpera_thread_preview_told after update on public.qorpera_surface_previews deferrable initially deferred
	for each row when (new.does_not_open = 'does_not_start' and old.does_not_open is null or new.status = 'ready' and old.status <> 'ready') execute function public.qorpera_thread_preview_told();

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)', E'hand_in.state in (''waiting'', ''landing'', ''landed'', ''live'')) then return ''verification''; end if;\n',
			E'hand_in.state in (''waiting'', ''landing'', ''landed'', ''live'')) then return ''verification''; end if;\n\tif p_session.thread_id is not null and public.qorpera_thread_cannot_open_says(p_session.id) is not null then return ''cannot_open''; end if;\n'],
		array['public.qorpera_surface_guard_track_approval()', E'\telsif v_block = ''mission'' then\n', E'\telsif v_block = ''cannot_open'' then\n\t\traise exception ''%'', public.qorpera_thread_cannot_open_says(new.session_id) using errcode = ''55000'';\n\telsif v_block = ''mission'' then\n'],
		array['public.qorpera_thread_build_fails(public.qorpera_surface_sessions,text,text,text)', E'\telsif v_hand_in.state in (''trying'', ''waiting'') then\n', E'\telsif v_hand_in.state in (''trying'', ''waiting'') and public.qorpera_surface_preview_does_not_open(p_error) is distinct from ''our_upload'' then\n'],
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

revoke all on function public.qorpera_surface_preview_does_not_open(text), public.qorpera_surface_preview_shows_now(public.qorpera_surface_previews), public.qorpera_thread_cannot_open(public.qorpera_thread_hand_ins),
	public.qorpera_thread_cannot_open_says(uuid), public.qorpera_thread_preview_marked(), public.qorpera_thread_preview_told() from public, anon, authenticated, service_role, qorpera_secret_broker;
