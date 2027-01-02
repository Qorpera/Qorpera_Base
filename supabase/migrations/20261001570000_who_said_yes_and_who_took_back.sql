alter table public.qorpera_surface_changes add column yes_by_user_id uuid, add column yes_at timestamptz, add column taken_back_by_user_id uuid, add column taken_back_at timestamptz, add column taken_back_version text;
comment on column public.qorpera_surface_changes.yes_by_user_id is
	'20261001570000: who said the newest yes to this change, and when, kept when somebody takes it back. Whether it was a person''s yes is for qorpera_change_has_a_yes to say.';

comment on column public.qorpera_surface_changes.taken_back_version is
	'20261001570000: the commit and its parent that were taken back. Only these come back with the yes they had when the undoing fails.';

create function public.qorpera_surface_change_keeps_who()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_undo public.qorpera_surface_jobs%rowtype; v_version constant text := concat_ws(' ', new.head_sha, new.parent_sha);
begin
	if old.status = 'discarded' and new.status <> 'discarded' then
		new.refused_by_user_id := null; new.dropped_by_user_id := null; new.dropped_with := null;
	end if;
	if new.approved_by_user_id is not null and (old.approved_by_user_id is distinct from new.approved_by_user_id or new.status = 'merging' and old.status <> 'merging') then
		new.yes_by_user_id := new.approved_by_user_id; new.yes_at := clock_timestamp();
		new.taken_back_by_user_id := null; new.taken_back_at := null; new.taken_back_version := null;
	elsif old.status = 'merged' and new.status <> 'merged' then
		select job.* into v_undo from public.qorpera_surface_jobs as job where job.surface_id = new.surface_id and job.kind = 'undo_change' and job.status in ('queued', 'running', 'completed')
			and (job.payload ->> 'changeId' = new.id::text or job.payload -> 'changeIds' ? new.id::text) order by job.created_at desc, job.id limit 1;
		new.taken_back_by_user_id := coalesce(v_undo.requested_by_user_id, auth.uid());
		new.taken_back_at := coalesce(v_undo.created_at, clock_timestamp());
		new.taken_back_version := v_version;
	elsif new.status = 'merged' and old.status <> 'merged' and old.taken_back_at is not null then
		-- WHY: a version made while the undoing ran is in nobody's code and has nobody's yes. It waits as it did, and the undoing can end all the same.
		if old.taken_back_version is distinct from v_version then return old; end if;
		new.approved_by_user_id := coalesce(new.approved_by_user_id, old.yes_by_user_id);
		new.taken_back_by_user_id := null; new.taken_back_at := null; new.taken_back_version := null;
	end if;
	return new;
end $$;
revoke all on function public.qorpera_surface_change_keeps_who() from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_change_keeps_who before update of status, approved_by_user_id on public.qorpera_surface_changes
	for each row when (old.status is distinct from new.status or old.approved_by_user_id is distinct from new.approved_by_user_id) execute function public.qorpera_surface_change_keeps_who();

create or replace function public.qorpera_change_decided(p_change public.qorpera_surface_changes)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when p_change.status in ('staged', 'conflicted') then null
		when p_change.status = 'discarded' and (p_change.taken_back_at is null or p_change.refused_by_user_id is not null or p_change.dropped_by_user_id is not null) then
			jsonb_build_object('how', case when p_change.refused_by_user_id is null then 'dropped' else 'no' end, 'byUserId', coalesce(p_change.refused_by_user_id, p_change.dropped_by_user_id),
				'at', public.qorpera_thread_time(p_change.resolved_at), 'with', p_change.dropped_with)
		when public.qorpera_change_has_a_yes(kept.change) then jsonb_build_object('how', 'yes', 'byUserId', coalesce((kept.change).approved_by_user_id, pressed.by_user_id),
			'at', public.qorpera_thread_time(coalesce(p_change.yes_at, pressed.at, case when p_change.status in ('merging', 'merged') then p_change.resolved_at end)))
		else jsonb_build_object('how', 'nobody', 'byUserId', null, 'at', null) end
		|| case when p_change.taken_back_at is not null or p_change.status = 'reverted' then jsonb_build_object('takenBack', jsonb_build_object(
			'byUserId', case when p_change.taken_back_at is null then undone.by_user_id else p_change.taken_back_by_user_id end, 'at', public.qorpera_thread_time(coalesce(p_change.taken_back_at, undone.at)))) else '{}' end
	from (select jsonb_populate_record(p_change, jsonb_build_object('approved_by_user_id', coalesce(p_change.approved_by_user_id, case when p_change.taken_back_at is not null then p_change.yes_by_user_id end))) as change) as kept
	left join lateral (select job.created_at as at, job.requested_by_user_id as by_user_id from public.qorpera_surface_jobs as job where job.surface_id = p_change.surface_id and job.kind = 'land_change'
		and (job.payload -> 'changeIds' ? p_change.id::text or job.payload ->> 'changeId' = p_change.id::text) order by job.created_at limit 1) as pressed on true
	left join lateral (select job.created_at as at, job.requested_by_user_id as by_user_id from public.qorpera_surface_jobs as job where job.surface_id = p_change.surface_id and job.kind = 'undo_change' and job.status = 'completed'
		and (job.payload ->> 'changeId' = p_change.id::text or job.payload -> 'changeIds' ? p_change.id::text) order by job.created_at desc limit 1) as undone on true
$$;
comment on function public.qorpera_change_decided(public.qorpera_surface_changes) is
	'20261001570000: who decided about a change and when: the yes with the moment it was said, also after somebody took the change back; who took it back and when stands beside it. A moment nobody knows is null, and never the moment of something else.';

create or replace function public.qorpera_hand_in_answered(p_change_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when decided.told ->> 'how' in ('yes', 'no') then jsonb_strip_nulls(jsonb_build_object('takenBack', decided.told -> 'takenBack'))
		|| jsonb_build_object('yes', decided.told ->> 'how' = 'yes', 'byUserId', decided.told -> 'byUserId', 'at', decided.told -> 'at') end
	from public.qorpera_surface_changes as change cross join lateral (select public.qorpera_change_decided(change) as told) as decided where change.id = p_change_id
$$;

create function public.qorpera_surface_decided(p_surface_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('decided', case when (shown.change).id is not null then public.qorpera_change_decided(shown.change) end, 'gone', case when gone.out_at >= coalesce((shown.change).published_at, '-infinity')
		then jsonb_build_object('title', public.qorpera_one_line((gone.change).title, 160)) || coalesce(public.qorpera_change_decided(gone.change) -> 'takenBack', '{}') end)
	from (select) as one
	left join lateral (select piece as change from public.qorpera_surface_changes as piece where piece.surface_id = p_surface_id and piece.status = 'merged' order by piece.published_at desc nulls last, piece.seq desc limit 1) as shown on true
	left join lateral (select piece as change, piece.resolved_at as out_at from public.qorpera_surface_changes as piece where piece.surface_id = p_surface_id and piece.status = 'reverted' and piece.published_at is not null order by piece.resolved_at desc nulls last, piece.seq desc limit 1) as gone on true
$$;
comment on function public.qorpera_surface_decided(uuid) is
	'20261001570000: who decided about the newest piece an app still shows, and, where it shows what it does because something was taken back since, what that was, by whom and when it was pressed.';
revoke all on function public.qorpera_surface_decided(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_company_made(uuid,timestamptz)', $patch$			(select public.qorpera_change_decided(change) from public.qorpera_surface_changes as change where change.surface_id = item.id and change.status = 'merged' and not public.qorpera_change_undone(change)
				order by change.published_at desc nulls last, change.seq desc limit 1) as decided,$patch$, '			public.qorpera_surface_decided(item.id) as decided,'],
		array['public.qorpera_company_made(uuid,timestamptz)', $patch$'decided', surface.decided, 'waiting'$patch$, $patch$'decided', surface.decided -> 'decided', 'gone', surface.decided -> 'gone', 'waiting'$patch$],
		array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', 'max(out.yes_at) filter', $patch$max((out.decided ->> 'at')::timestamptz) filter$patch$]];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001570000 does not know % any more', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

drop trigger qorpera_surface_guard_track_approval on public.qorpera_surface_changes;
-- WHY: an undoing that failed only puts the old state back, with the yes it had. Asked for a new yes there, the undoing could never end, and the work would stand as waiting while it is in the code.
create trigger qorpera_surface_guard_track_approval before update of status on public.qorpera_surface_changes
	for each row when (old.status in ('staged','conflicted') and new.status in ('merging','merged')
		and not (new.status = 'merged' and old.taken_back_at is not null and new.taken_back_at is null and new.yes_at is not distinct from old.yes_at
			and old.taken_back_version is not distinct from concat_ws(' ', new.head_sha, new.parent_sha)))
	execute function public.qorpera_surface_guard_track_approval();
