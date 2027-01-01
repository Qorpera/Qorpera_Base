set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_company_work_now(uuid,uuid,timestamptz)') is null then
		raise exception '20261001523600 needs 20261001523500'; end if;
end $$;

create function public.qorpera_read_session_page(p_session_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_user constant uuid := auth.uid();
	v_now constant timestamptz := statement_timestamp();
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_asked uuid;
	v_untried constant text := ' (moved onto newer work, untried)';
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
		'ownHost', v_surface.publish_target in ('github_pr', 'github_push') and v_surface.external_host_url is not null,
		'goesLive', case when v_surface.archetype <> 'live_build' then null
			when v_surface.publish_target <> 'qorpera_edge' then 'after_publish'
			when v_session.applies_directly and v_surface.applies_directly then 'by_itself'
			when v_surface.auto_publish then 'after_yes' else 'after_publish' end,
		'made', coalesce((select jsonb_agg(jsonb_build_object('changeId', change.id, 'title', public.qorpera_one_line(change.title, 160),
				'says', public.qorpera_one_line(coalesce(handed.notice, change.summary), 600), 'status', change.status,
				'at', change.created_at, 'liveAt', case when change.status = 'merged' then change.published_at end,
				'yes', change.status in ('merging', 'merged') and public.qorpera_change_has_a_yes(change),
				'yesBy', case when public.qorpera_change_has_a_yes(change) then change.approved_by_user_id end)
				order by change.seq desc)
			from public.qorpera_surface_changes as change
			left join lateral public.qorpera_change_handed_in(v_session.worker_id, change.head_sha) as handed on true
			where change.session_id = v_session.id and change.status <> 'discarded'), '[]'),
		'sentence', (select jsonb_build_object('says', public.qorpera_one_line(entry.says, 300), 'ended', case when entry.place = 'ended' then entry.ended_as end,
				'note', case when entry.place = 'ended' then public.qorpera_one_line(replace(entry.ended_note, v_untried, ''), 600) end,
				'at', case when entry.place = 'ended' then entry.ended_at end,
				'current', entry.place = 'ended' and entry.ended_note not like '%' || v_untried)
			from public.qorpera_to_prove as entry
			where entry.ended_by_session_id = v_session.id or entry.id = v_session.to_prove_id
				and (entry.place <> 'ended' or entry.ended_by_session_id is null and entry.ended_at >= v_session.created_at)
			order by entry.ended_by_session_id = v_session.id desc nulls last limit 1),
		'tried', (select jsonb_build_object('passed', stranger.checks_summary ->> 'status' = 'passed',
				'saw', public.qorpera_one_line(split_part(stranger.checks_summary ->> 'summary', 'For the drawer:', 1), 600), 'at', stranger.closed_at,
				'current', coalesce(stranger.origin_ref ->> 'triesCommit' = (select change.head_sha from public.qorpera_surface_changes as change
					where change.session_id = v_session.id and change.status not in ('discarded', 'reverted') order by change.seq desc limit 1), false))
			from public.qorpera_surface_sessions as stranger
			where stranger.tries_session_id = v_session.id and stranger.closed_at is not null and stranger.checks_summary ->> 'status' in ('passed', 'failed')
			order by stranger.closed_at desc, stranger.id limit 1));
end $$;

create function public.qorpera_answer_shown_work(p_session_id uuid, p_shown jsonb, p_yes boolean, p_why text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_profile uuid;
	v_surface_id uuid;
	v_surface public.qorpera_surfaces%rowtype;
	v_open jsonb;
	v_moving boolean;
	v_ids uuid[];
	v_under text;
	v_waits boolean;
begin
	select session.profile_id, session.surface_id into v_profile, v_surface_id from public.qorpera_surface_sessions as session where session.id = p_session_id for update;
	if not found then raise exception 'There is no such session' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_profile, true);
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_surface_id for update;
	perform 1 from public.qorpera_surface_changes as change where change.session_id = p_session_id order by change.seq, change.id for update;
	select coalesce(jsonb_object_agg(change.id, change.head_sha), '{}'), coalesce(bool_or(change.status = 'merging'), false) into v_open, v_moving
	from public.qorpera_surface_changes as change where change.session_id = p_session_id and change.status in ('staged', 'merging', 'conflicted');
	if p_yes is null or v_moving or v_open = '{}' or p_shown is distinct from v_open then
		raise exception 'This work has changed since it was shown' using errcode = '55000', detail = 'changed'; end if;
	if p_yes then
		v_ids := array(select shown.id::uuid from jsonb_object_keys(v_open) as shown(id));
		if public.qorpera_website_preview_head(v_surface) is not null and public.qorpera_surface_needs_standalone_reconciliation(v_surface, v_ids) then
			select string_agg(under.title, ', ' order by under.created_at, under.id), bool_or(under.status in ('staged', 'conflicted')) into v_under, v_waits
			from public.qorpera_surface_changes as under where under.surface_id = v_surface.id and under.status not in ('merged', 'merging') and under.id <> all (v_ids)
				and under.id in (select unnest(change.preview_base_change_ids) from public.qorpera_surface_changes as change where change.id = any (v_ids));
			raise exception '%', left(v_under, 600) using errcode = '55000', detail = case when v_waits then 'built_on_waiting' else 'built_on_gone' end;
		end if;
		return public.qorpera_approve_session_all(p_session_id);
	end if;
	return public.qorpera_discard_surface_session(p_session_id, left(nullif(btrim(p_why), ''), 1000));
end $$;

revoke all on function public.qorpera_read_session_page(uuid), public.qorpera_answer_shown_work(uuid, jsonb, boolean, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_session_page(uuid), public.qorpera_answer_shown_work(uuid, jsonb, boolean, text) to authenticated;
comment on function public.qorpera_answer_shown_work(uuid, jsonb, boolean, text) is
	'20261001523600: a yes or a no to exactly the open changes that were shown, each with its commit. Anything more, less or newer in the session refuses both.';
comment on function public.qorpera_read_session_page(uuid) is
	'20261001523600: what one session''s page needs beside its conversation, read for one moment: who asked for it and when, whether '
	'it is at work, every change it made that was not thrown away, when it went live, the sentence it set out to show and how that ended, and what the last stranger saw.';
