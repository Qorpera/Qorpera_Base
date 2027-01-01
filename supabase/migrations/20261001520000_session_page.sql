set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_picture(public.qorpera_surfaces)') is null
		or to_regprocedure('public.qorpera_company_work_now(uuid,uuid,timestamptz)') is null then
		raise exception '20261001520000 needs 20261001519000'; end if;
end $$;

create function public.qorpera_change_picture(p_surface public.qorpera_surfaces, p_worker_id uuid, p_head_sha text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('path', entry.path, 'at', handed.at)
	from public.qorpera_change_handed_in(p_worker_id, p_head_sha) as handed
	join public.qorpera_company_files as file on file.profile_id = p_surface.profile_id
	cross join lateral unnest(array['main/', 'worktrees/' || p_worker_id || '/']) with ordinality as place(folder, rank)
	join public.qorpera_folder_entries as entry on entry.environment_id = file.environment_id and entry.kind = 'file'
		and entry.key_sha256 = extensions.digest(public.qorpera_folder_key('code/' || p_surface.repository_key || '/' || place.folder
			|| handed.picture), 'sha256')
	where p_surface.source_kind = 'code_repo' and handed.picture is not null and entry.bytes between 1 and 4194304
		and (place.rank = 1 or entry.updated_at <= handed.at + interval '10 minutes')
	order by place.rank limit 1
$$;

create or replace function public.qorpera_surface_picture(p_surface public.qorpera_surfaces)
returns jsonb language sql stable security definer set search_path = '' as $$
	select shot.picture || jsonb_build_object('behind', newest.behind)
	from (select change.head_sha, session.worker_id, row_number() over (order by change.created_at desc, change.id) - 1 as behind
		from public.qorpera_surface_changes as change
		join public.qorpera_surface_sessions as session on session.id = change.session_id and not session.is_internal
		where change.surface_id = p_surface.id and change.status in ('staged', 'conflicted', 'merging', 'merged')
		order by change.created_at desc, change.id limit 12) as newest
	cross join lateral (select public.qorpera_change_picture(p_surface, newest.worker_id, newest.head_sha) as picture) as shot
	where shot.picture is not null
	order by newest.behind limit 1
$$;

create function public.qorpera_read_session_page(p_session_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_user constant uuid := auth.uid();
	v_now constant timestamptz := statement_timestamp();
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_asked uuid;
begin
	select session.* into v_session from public.qorpera_surface_sessions as session where session.id = p_session_id;
	if auth.role() is distinct from 'authenticated' or v_user is null or v_session.id is null
		or public.qorpera_member_role(v_session.profile_id) is null then
		raise exception 'There is no such session' using errcode = 'P0002'; end if;
	if v_session.tries_session_id is not null then
		return public.qorpera_read_session_page(v_session.tries_session_id); end if;
	select surface.* into strict v_surface from public.qorpera_surfaces as surface where surface.id = v_session.surface_id;
	v_asked := case when v_session.origin_kind in ('member', 'point_to_change') then v_session.created_by_user_id
		when v_session.parent_run_id is not null and coalesce((v_session.origin_ref ->> 'inPerson')::boolean, true)
			then public.qorpera_run_asked_by(v_session.parent_run_id) end;

	return jsonb_build_object('schema', 'qorpera.session-page/v1', 'at', v_now,
		'sessionId', v_session.id, 'surfaceId', v_surface.id, 'surfaceSlug', v_surface.slug, 'surfaceTitle', v_surface.title,
		'startedAt', v_session.created_at, 'askedBy', v_asked,
		'work', (select work.line || jsonb_build_object('alive', work.alive)
			from public.qorpera_company_work_now(v_session.profile_id, v_user, v_now) as work
			where (work.line ->> 'id')::uuid = v_session.id),
		'seen', public.qorpera_site_seen_outside(v_surface.site_id),
		'goesLive', case when v_surface.site_id is null and v_surface.external_host_url is null then null
			when v_session.applies_directly and v_surface.applies_directly then 'by_itself'
			when v_surface.auto_publish then 'after_yes' else 'after_publish' end,
		'made', coalesce((select jsonb_agg(jsonb_build_object('changeId', change.id, 'title', public.qorpera_one_line(change.title, 160),
				'says', public.qorpera_one_line(coalesce(handed.notice, change.summary), 600), 'status', change.status,
				'at', change.created_at, 'liveAt', case when change.status = 'merged' then change.published_at end,
				'yes', change.status in ('merging', 'merged') and public.qorpera_change_has_a_yes(change),
				'yesBy', case when public.qorpera_change_has_a_yes(change) then change.approved_by_user_id end,
				'picture', public.qorpera_change_picture(v_surface, v_session.worker_id, change.head_sha))
				order by change.seq desc)
			from public.qorpera_surface_changes as change
			left join lateral public.qorpera_change_handed_in(v_session.worker_id, change.head_sha) as handed on true
			where change.session_id = v_session.id and change.status <> 'discarded'), '[]'),
		'tried', coalesce((select jsonb_agg(jsonb_build_object('says', public.qorpera_one_line(entry.says, 300),
				'passed', stranger.checks_summary ->> 'status' = 'passed', 'saw', public.qorpera_one_line(stranger.checks_summary ->> 'summary', 600),
				'at', stranger.closed_at, 'current', stranger.id = v_session.verification_request_id)
				order by stranger.created_at desc)
			from public.qorpera_surface_sessions as stranger left join public.qorpera_to_prove as entry on entry.id = stranger.to_prove_id
			where stranger.tries_session_id = v_session.id and stranger.closed_at is not null
				and stranger.checks_summary ->> 'status' in ('passed', 'failed')), '[]'));
end $$;

revoke all on function public.qorpera_change_picture(public.qorpera_surfaces, uuid, text), public.qorpera_read_session_page(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_session_page(uuid) to authenticated;
comment on function public.qorpera_read_session_page(uuid) is
	'20261001520000: what one session''s page needs beside its conversation, read for one moment: who asked for it and when, whether '
	'it is at work, every change it made that was not thrown away, with its picture and when it went live, and what strangers saw.';
