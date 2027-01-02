create function public.qorpera_surface_change_version(p_change public.qorpera_surface_changes)
returns text language sql stable set search_path = '' as $$
	select case when p_change.kind = 'git_range' then p_change.head_sha
		else encode(sha256(convert_to(jsonb_build_array(p_change.patch_manifest, p_change.base_files)::text, 'UTF8')), 'hex') end
$$;
comment on function public.qorpera_surface_change_version(public.qorpera_surface_changes) is
	'20261001550000: what tells two versions of one change apart: the commit, and for a change without commits its content, which is rewritten in place under the same head_sha. '
	'Work put on a newer main is a new version also when its own lines are the same, because what would go live is no longer what was seen. Title, summary and picture are no part of it: they describe the work and do not go live.';

create function public.qorpera_surface_change_takes(p_change public.qorpera_surface_changes, p_include_dependencies boolean)
returns uuid[] language sql stable security definer set search_path = '' as $$
	with recursive along(id) as (
		select p_change.id
		union
		select needed.id from along
		join public.qorpera_surface_changes as change on change.id = along.id and change.session_id = p_change.session_id and change.surface_id = p_change.surface_id
		cross join lateral unnest(change.depends_on_change_ids) as needed(id)
		where coalesce(p_include_dependencies, true)
	)
	select coalesce(array_agg(change.id order by change.seq, change.id), '{}') from along
	join public.qorpera_surface_changes as change on change.id = along.id and change.session_id = p_change.session_id and change.surface_id = p_change.surface_id
	where change.status in ('staged', 'conflicted')
$$;
comment on function public.qorpera_surface_change_takes(public.qorpera_surface_changes, boolean) is
	'20261001550000: the open changes a yes to this one takes: itself and what it depends on in its session, through changes of any status. The yes and the comparison of what was shown both ask here.';

-- WHY: volatile, or it would compare with what was there before the locks were waited for, and a version that came in just then would pass as the one shown.
create function public.qorpera_surface_assert_shown(p_shown jsonb, p_change_ids uuid[])
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
	if p_shown is distinct from (
		select coalesce(jsonb_object_agg(change.id, public.qorpera_surface_change_version(change)), '{}')
		from public.qorpera_surface_changes as change where change.id = any (p_change_ids)
	) then
		raise exception 'This has changed since you saw it. Look at it again.' using errcode = '55000', detail = 'changed';
	end if;
end $$;
comment on function public.qorpera_surface_assert_shown(jsonb, uuid[]) is
	'20261001550000: refuses a yes when {changeId: version} that was shown is not exactly what the yes would take. The caller holds the changes.';

create function public.qorpera_surface_hold_for_yes(p_surface_id uuid, p_session_ids uuid[])
returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
	v_profile_id uuid;
begin
	select surface.profile_id into strict v_profile_id from public.qorpera_surfaces as surface where surface.id = p_surface_id;
	perform public.qorpera_assert_surface_member(v_profile_id, true);
	perform 1 from public.qorpera_surface_sessions as session
	where session.id = any (p_session_ids) and session.surface_id = p_surface_id order by session.id for update;
	perform 1 from public.qorpera_surfaces as surface where surface.id = p_surface_id for update;
	perform 1 from public.qorpera_surface_changes as change
	where change.session_id = any (p_session_ids) and change.surface_id = p_surface_id
	order by change.created_at, change.seq, change.id for update;
	return array(select change.id from public.qorpera_surface_changes as change
		where change.session_id = any (p_session_ids) and change.surface_id = p_surface_id and change.status in ('staged', 'conflicted'));
end $$;
comment on function public.qorpera_surface_hold_for_yes(uuid, uuid[]) is
	'20261001550000: checks the member, holds the sessions, the surface and their changes in the order every approval takes them, and answers with the changes a yes to those sessions takes.';

create function public.qorpera_approve_session_all(p_session_id uuid, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_surface_id uuid;
begin
	select session.surface_id into v_surface_id from public.qorpera_surface_sessions as session where session.id = p_session_id;
	if found and nullif(p_shown, 'null') is not null then
		perform public.qorpera_surface_assert_shown(p_shown, public.qorpera_surface_hold_for_yes(v_surface_id, array[p_session_id]));
	end if;
	return public.qorpera_approve_session_all(p_session_id);
end $$;
comment on function public.qorpera_approve_session_all(uuid, jsonb) is
	'20261001550000: the yes to a session, for exactly the versions in p_shown {changeId: version}. Null compares nothing.';

create function public.qorpera_approve_surface_change(p_change_id uuid, p_include_dependencies boolean, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_change public.qorpera_surface_changes%rowtype;
begin
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = p_change_id;
	if found and nullif(p_shown, 'null') is not null then
		perform public.qorpera_surface_hold_for_yes(v_change.surface_id, array[v_change.session_id]);
		perform public.qorpera_surface_assert_shown(p_shown, public.qorpera_surface_change_takes(v_change, p_include_dependencies));
	end if;
	return public.qorpera_approve_surface_change(p_change_id, p_include_dependencies);
end $$;
comment on function public.qorpera_approve_surface_change(uuid, boolean, jsonb) is
	'20261001550000: the yes to one change and the open ones it depends on, for exactly the versions in p_shown {changeId: version}. Null compares nothing.';

create function public.qorpera_ship_surface_track(p_session_id uuid, p_publish boolean, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_surface_id uuid;
begin
	select session.surface_id into v_surface_id from public.qorpera_surface_sessions as session where session.id = p_session_id;
	if found and nullif(p_shown, 'null') is not null then
		perform public.qorpera_surface_assert_shown(p_shown, public.qorpera_surface_hold_for_yes(v_surface_id, array[p_session_id]));
	end if;
	return public.qorpera_ship_surface_track(p_session_id, p_publish);
end $$;
comment on function public.qorpera_ship_surface_track(uuid, boolean, jsonb) is
	'20261001550000: ships a session for exactly the versions in p_shown {changeId: version}; {} when nothing is open and it only publishes. Null compares nothing.';

create function public.qorpera_combine_surface_tracks(p_surface_id uuid, p_session_ids uuid[], p_land boolean, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if p_land and nullif(p_shown, 'null') is not null and exists (select 1 from public.qorpera_surfaces as surface where surface.id = p_surface_id) then
		perform public.qorpera_surface_assert_shown(p_shown, public.qorpera_surface_hold_for_yes(p_surface_id, p_session_ids));
	end if;
	return public.qorpera_combine_surface_tracks(p_surface_id, p_session_ids, p_land);
end $$;
comment on function public.qorpera_combine_surface_tracks(uuid, uuid[], boolean, jsonb) is
	'20261001550000: ships several sessions together for exactly the versions in p_shown {changeId: version}. Null, or a preview, compares nothing.';

revoke all on function public.qorpera_surface_change_version(public.qorpera_surface_changes) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_surface_change_takes(public.qorpera_surface_changes, boolean) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_surface_assert_shown(jsonb, uuid[]) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_surface_hold_for_yes(uuid, uuid[]) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_approve_session_all(uuid, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_approve_surface_change(uuid, boolean, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_ship_surface_track(uuid, boolean, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_combine_surface_tracks(uuid, uuid[], boolean, jsonb) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_approve_session_all(uuid, jsonb) to authenticated;
grant execute on function public.qorpera_approve_surface_change(uuid, boolean, jsonb) to authenticated;
grant execute on function public.qorpera_ship_surface_track(uuid, boolean, jsonb) to authenticated;
grant execute on function public.qorpera_combine_surface_tracks(uuid, uuid[], boolean, jsonb) to authenticated;

do $do$
declare
	v_edit record;
	v_definition text;
begin
	for v_edit in select * from (values
		('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
			$old$				'headSha', ch.head_sha,
$old$,
			$new$				'headSha', ch.head_sha,
				'version', case when ch.status in ('staged', 'conflicted') then public.qorpera_surface_change_version(ch) end,
$new$),
		('public.qorpera_review_surface_session(uuid,text,uuid,jsonb)'::regprocedure,
			$old$	if v_surface.status <> 'active' or v_session.state not in ('ready', 'completed') or v_session.question is not null
$old$,
			$new$	if nullif(p_review -> 'shown', 'null') is not null then
		perform public.qorpera_surface_assert_shown(p_review -> 'shown', array(select c.id from public.qorpera_surface_changes c
			where c.session_id = p_session_id and c.status in ('staged', 'conflicted')));
	end if;
	p_review := p_review - 'shown';
	if v_surface.status <> 'active' or v_session.state not in ('ready', 'completed') or v_session.question is not null
$new$),
		('public.qorpera_approve_surface_change(uuid,boolean)'::regprocedure,
			$old$	-- WHY: 20260930860000 resolves transitive open dependencies safely with a depth/cycle guard and excludes merged/discarded rows.
	if coalesce(p_include_dependencies, true) and cardinality(v_change.depends_on_change_ids) > 0 then
		with recursive deps(cid, depth, visited) as (
			select v_change.id, 0, array[v_change.id]
			union all
			select dep_id, d.depth + 1, d.visited || dep_id
			from deps d
			join public.qorpera_surface_changes ch
				on ch.id = d.cid
				and ch.surface_id = v_change.surface_id
				and ch.session_id = v_change.session_id
			cross join lateral unnest(coalesce(ch.depends_on_change_ids, '{}'::uuid[])) as dep_id
			where d.depth < 32
				and not (dep_id = any(d.visited))
		)
		select coalesce(array_agg(ch.id order by ch.seq asc, ch.id asc), array[v_change.id])
		into v_target_ids
		from (select distinct cid from deps) u
		join public.qorpera_surface_changes ch
			on ch.id = u.cid
			and ch.surface_id = v_change.surface_id
			and ch.session_id = v_change.session_id
			and ch.status in ('staged', 'conflicted');
	else
		v_target_ids := array[v_change.id];
	end if;
$old$,
			$new$	v_target_ids := public.qorpera_surface_change_takes(v_change, p_include_dependencies);
$new$)
	) as edit(function, before, after) loop
		v_definition := pg_catalog.pg_get_functiondef(v_edit.function);
		if length(v_definition) - length(replace(v_definition, v_edit.before, '')) <> length(v_edit.before) then
			raise exception '20261001550000: % has changed', v_edit.function; end if;
		execute replace(v_definition, v_edit.before, v_edit.after);
	end loop;
end $do$;
