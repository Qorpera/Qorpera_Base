set local lock_timeout = '3s';

create function public.qorpera_surface_is_ours_to_publish(p_surface public.qorpera_surfaces)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_surface.status = 'active' and p_surface.source_kind = 'code_repo' and p_surface.repository_key is not null and p_surface.publish_target = 'qorpera_edge'
		and exists (select 1 from public.qorpera_company_sites as site where site.id = p_surface.site_id and site.taken_down_at is null)
$$;
revoke all on function public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces) from public, anon, authenticated, service_role;
comment on function public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces) is 'Whether a yes alone can put a change of this page live: it is served here, and nobody has to look it through first.';

-- WHY: what is on its way in lands before a yes given after it, so it goes live with that yes as well. So does a take-back that is in and not out yet, for it changes the page outside.
create function public.qorpera_surface_goes(p_surface_id uuid)
returns table(change_id uuid, session_id uuid, title text, head_sha text, landed boolean, taken_back boolean, at timestamptz) language sql stable security definer set search_path = '' as $$
	select change.id, change.session_id, public.qorpera_one_line(change.title, 200), change.head_sha, change.status = 'merged', false, change.resolved_at from public.qorpera_surface_changes as change
	where change.surface_id = p_surface_id and change.status in ('merging', 'merged') and change.published_at is null
	union all
	select change.id, change.session_id, public.qorpera_one_line(change.title, 200), undo.main, true, true, undo.at from (select (job.payload ->> 'changeId')::uuid as change_id, max(job.payload ->> 'undoneMain') as main, max(job.completed_at) as at from public.qorpera_surface_jobs as job
			where job.surface_id = p_surface_id and job.kind = 'undo_change' and job.status = 'completed' and job.payload ? 'undoneMain' and not job.payload ? 'takenOutAt' and not job.payload ? 'notBuilt' group by 1) as undo
		join public.qorpera_surface_changes as change on change.id = undo.change_id and change.surface_id = p_surface_id and change.published_at is not null
$$;
revoke all on function public.qorpera_surface_goes(uuid) from public, anon, authenticated, service_role;
create function public.qorpera_surface_goes_along(p_surface_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_object_agg(goes.change_id, goes.head_sha), '{}') from public.qorpera_surface_goes(p_surface_id) as goes
$$;
revoke all on function public.qorpera_surface_goes_along(uuid) from public, anon, authenticated, service_role;

-- WHY: main is published whole, and some of it belongs to no change of this page. The record of main names every move, so what has come since the last publish can be said, though not asked about one by one.
create function public.qorpera_surface_beyond(p_surface public.qorpera_surfaces)
returns jsonb language sql stable security definer set search_path = '' as $$
	with recursive own(before, after) as (
		select change.landed_main_before, change.landed_main_after from public.qorpera_surface_changes as change where change.surface_id = p_surface.id and change.landed_main_after is not null
		union select job.payload ->> 'undoneFrom', job.payload ->> 'undoneMain' from public.qorpera_surface_jobs as job where job.surface_id = p_surface.id and job.kind = 'undo_change' and job.payload ? 'undoneMain'
	), back(sha) as (select p_surface.live_head_sha union select own.before from back join own on own.after = back.sha),
	repo as (select repository.* from public.qorpera_code_repositories as repository where repository.profile_id = p_surface.profile_id and repository.archived_at is null and lower(repository.owner || '/' || repository.name) = lower(p_surface.repository_key) limit 1),
	moved as (select move.kind, move.main_after from public.qorpera_code_changes as move join repo on repo.environment_id = move.environment_id and repo.owner = move.owner and repo.name = move.name
		where move.main_after is distinct from move.main_before and move.main_after is not null and not exists (select 1 from own where own.after = move.main_after)
			and move.n > coalesce((select max(known.n) from public.qorpera_code_changes as known where known.environment_id = repo.environment_id and known.owner = repo.owner and known.name = repo.name and known.main_after = p_surface.published_head_sha), 0)),
	theirs as (select distinct other.id, other.title, change.landed_main_after as after from public.qorpera_surfaces as other join public.qorpera_surface_changes as change on change.surface_id = other.id
		where other.profile_id = p_surface.profile_id and other.id <> p_surface.id and lower(other.repository_key) = lower(p_surface.repository_key) and change.landed_main_after in (select moved.main_after from moved)),
	facts as (select p_surface.published_head_sha is null and not exists (select 1 from public.qorpera_company_sites as site where site.id = p_surface.site_id and (site.current_version_id is not null or site.live_deployment_id is not null)) as first,
		exists (select 1 from moved where moved.kind = 'pull') as github,
		(select coalesce(jsonb_agg(distinct public.qorpera_one_line(theirs.title, 200)), '[]') from theirs) as apps,
		exists (select 1 from moved where moved.kind <> 'pull' and not exists (select 1 from theirs where theirs.after = moved.main_after)) as pushed,
		p_surface.published_head_sha is not null and (not exists (select 1 from back where back.sha = p_surface.published_head_sha) or exists (select 1 from repo where repo.last_main is not null and not exists (select 1 from back where back.sha = repo.last_main))) as more)
	select jsonb_build_object('first', facts.first, 'fromGitHub', not facts.first and facts.github, 'apps', case when facts.first then '[]' else facts.apps end,
		'other', not facts.first and (facts.pushed or facts.more and not facts.github and facts.apps = '[]')) from facts
$$;
revoke all on function public.qorpera_surface_beyond(public.qorpera_surfaces) from public, anon, authenticated, service_role;
comment on function public.qorpera_surface_beyond(public.qorpera_surfaces) is 'What goes live with this page beside its own changes: everything, where it was never live (first), and since the last publish what came from GitHub, from other apps in the same code, or from anywhere else.';

create function public.qorpera_read_goes_live(p_surface_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype;
begin
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = p_surface_id;
	if not found then raise exception 'There is no such page' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id, false);
	return jsonb_build_object('schema', 'qorpera.goes-live/v1', 'surfaceId', v_surface.id, 'public', coalesce((select site.is_public from public.qorpera_company_sites as site where site.id = v_surface.site_id), false),
		'beyond', public.qorpera_surface_beyond(v_surface),
		'goes', (select coalesce(jsonb_agg(jsonb_build_object('changeId', goes.change_id, 'sessionId', goes.session_id, 'title', goes.title, 'headSha', goes.head_sha, 'landed', goes.landed, 'takenBack', goes.taken_back) order by goes.taken_back, goes.at nulls last, goes.change_id), '[]')
			from public.qorpera_surface_goes(v_surface.id) as goes));
end $$;
revoke all on function public.qorpera_read_goes_live(uuid) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_read_goes_live(uuid) to authenticated;
comment on function public.qorpera_read_goes_live(uuid) is 'Everything that changes this page outside as soon as it is put live, all of it: what has a yes and is not live yet, and what was taken back and is not out yet. And whether the page is public. It is what somebody must have seen before they put it live.';

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_summary_json(public.qorpera_surfaces)', $patch$	select jsonb_build_object(
		'id', p_surface.id,$patch$, $patch$	select jsonb_build_object('yesPutsLive', public.qorpera_surface_is_ours_to_publish(p_surface)) || jsonb_build_object(
		'id', p_surface.id,$patch$],
		-- WHY: this yes was given to a button that says it goes live. It holds for this session alone and is written nowhere else, so the next yes is asked for again.
		array['public.qorpera_approve_session_all(uuid)', $patch$				jsonb_build_object('changeIds', to_jsonb(v_change_ids), 'autoPublish', v_surface.auto_publish)
$patch$, $patch$				jsonb_build_object('changeIds', to_jsonb(v_change_ids), 'autoPublish', v_surface.auto_publish)
					|| case when nullif(current_setting('qorpera.yes_puts_live', true), '')::jsonb ->> 'sessionId' = p_session_id::text
						then jsonb_build_object('autoPublish', true, 'yesAlong', current_setting('qorpera.yes_puts_live')::jsonb -> 'along') else '{}' end
$patch$],
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', $patch$	v_to_seq integer;
$patch$, $patch$	v_to_seq integer;
	v_goes uuid[];
$patch$],
		-- WHY: what else has landed since this yes stands on main as well, and nobody has seen it with this. Then nothing goes live, and the page says what has come.
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', $patch$			if ((coalesce((v_job.payload ->> 'autoPublish')::boolean, false)$patch$, $patch$			if v_job.payload ? 'yesAlong' then
				v_goes := array(select change.id from public.qorpera_surface_changes as change where change.surface_id = v_job.surface_id and change.status = 'merged' and change.published_at is null);
				if exists (select 1 from unnest(v_goes) as goes(id) where goes.id <> all (v_change_ids) and not (v_job.payload -> 'yesAlong') ? goes.id::text) then
					v_goes := null; v_job.payload := v_job.payload || '{"autoPublish":false}'; end if;
			end if;
			if ((coalesce((v_job.payload ->> 'autoPublish')::boolean, false)$patch$],
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', $patch$		elsif p_status = 'conflicted' then
$patch$, $patch$			if v_goes is not null then perform public.qorpera_surface_pin_publish(v_job.surface_id, p_main_after, v_goes); end if;
		elsif p_status = 'conflicted' then
$patch$],
		-- WHY: a version that was put together anew is not the one that was shown with the yes, so it lands and waits.
		array['public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)', $patch$'autoPublish', coalesce((v_job.payload ->> 'autoPublish')::boolean, v_surface.auto_publish)$patch$,
			$patch$'autoPublish', coalesce((v_job.payload ->> 'autoPublish')::boolean and not v_job.payload ? 'yesAlong', v_surface.auto_publish)$patch$],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)', $patch$						when picked.shown_head_sha is not null then '[]'::jsonb$patch$, $patch$						when j.payload ? 'yesChangeIds' then j.payload -> 'yesChangeIds'
						when picked.shown_head_sha is not null then '[]'::jsonb$patch$],
		array['public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamp with time zone)', $patch$	if nullif(p_job.payload ->> 'pinnedHeadSha', '') is not null then$patch$, $patch$	if nullif(p_job.payload ->> 'pinnedHeadSha', '') is not null and not p_job.payload ? 'yesChangeIds' then$patch$],
		-- WHY: a take-back that landed after the pin is not in what went out, and none of its own was queued while this waited.
		array['public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamp with time zone)', $patch$		last_publish_error = null,
		updated_at = p_now
	where id = p_job.surface_id;
end $patch$, $patch$		last_publish_error = null,
		updated_at = p_now
	where id = p_job.surface_id;
	if p_job.payload ? 'yesChangeIds' then perform public.qorpera_surface_take_backs_follow(p_job.surface_id); end if;
end $patch$],
		-- WHY: a pinned publish counts only the undo it was made for. This one carries every undo that was in when it was pinned.
		array['public.qorpera_take_backs_out(public.qorpera_surface_jobs,text,timestamp with time zone)', $patch$	if not v_pinned then v_until :=$patch$, $patch$	if p_publish.payload ? 'yesChangeIds' then v_until := greatest(v_until, (p_publish.payload ->> 'pinnedAt')::timestamptz); end if;
	if not v_pinned then v_until :=$patch$]];
	v_i integer; v_definition text; v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001569000 does not know % any more (% places): %', v_patches[v_i][1], v_count, left(v_patches[v_i][2], 90); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

create function public.qorpera_surface_take_backs_follow(p_surface_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_undo public.qorpera_surface_jobs%rowtype;
begin
	select job.* into v_undo from public.qorpera_surface_jobs as job where job.surface_id = p_surface_id and job.kind = 'undo_change' and job.status = 'completed' and job.payload ? 'undoneMain' and not job.payload ? 'takenOutAt' and not job.payload ? 'notBuilt'
	order by job.completed_at desc, job.id desc limit 1;
	if not found then return; end if;
	select surface.* into strict v_surface from public.qorpera_surfaces as surface where surface.id = p_surface_id;
	perform public.qorpera_take_back_publishes(v_surface, v_undo.payload ->> 'undoneMain', v_undo.requested_by_user_id);
end $$;
revoke all on function public.qorpera_surface_take_backs_follow(uuid) from public, anon, authenticated, service_role;

create function public.qorpera_surface_pin_publish(p_surface_id uuid, p_head text, p_change_ids uuid[])
returns void language plpgsql security definer set search_path = '' as $$
begin
	if coalesce(p_head, '') !~ '^[0-9a-f]{40}$' then raise exception 'A publish at a yes needs the exact commit' using errcode = '22023'; end if;
	update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('pinnedHeadSha', p_head, 'yesChangeIds', to_jsonb(p_change_ids), 'pinnedAt', clock_timestamp()), updated_at = clock_timestamp()
	where surface_id = p_surface_id and kind = 'publish_surface' and status = 'queued' and not payload ? 'review';
end $$;
revoke all on function public.qorpera_surface_pin_publish(uuid, text, uuid[]) from public, anon, authenticated, service_role;
comment on function public.qorpera_surface_pin_publish(uuid, text, uuid[]) is 'The publish that waits for this page puts exactly this commit live and marks exactly these changes as live. What lands after it waits for a yes of its own.';

create function public.qorpera_put_live_what_was_shown(p_surface_id uuid, p_shown jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_answer jsonb;
begin
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = p_surface_id for update;
	if not found then raise exception 'There is no such page' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id, true);
	if not public.qorpera_surface_is_ours_to_publish(v_surface) then raise exception 'This does not go live by a yes alone' using errcode = '55000', detail = 'not_ours_to_publish'; end if;
	if p_shown is distinct from public.qorpera_surface_goes_along(p_surface_id) or p_shown = '{}' or exists (select 1 from public.qorpera_surface_changes as change where change.surface_id = p_surface_id and change.status = 'merging') then
		raise exception 'More has come to this page since it was shown' using errcode = '55000', detail = 'more_goes_live'; end if;
	v_answer := public.qorpera_publish_surface(p_surface_id);
	perform public.qorpera_surface_pin_publish(p_surface_id, v_surface.live_head_sha, array(select goes.change_id from public.qorpera_surface_goes(p_surface_id) as goes where not goes.taken_back));
	return v_answer;
end $$;
revoke all on function public.qorpera_put_live_what_was_shown(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_put_live_what_was_shown(uuid, jsonb) to authenticated;
comment on function public.qorpera_put_live_what_was_shown(uuid, jsonb) is 'Puts live exactly what was shown of a page that has a yes already, by change and head. Refused with the detail more_goes_live where anything else would go with it.';

create function public.qorpera_yes_puts_it_live(p_session_id uuid, p_shown jsonb, p_along jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_answer jsonb;
begin
	-- WHY: the session before the page, as every other yes, so that the two never wait for each other.
	perform 1 from public.qorpera_surface_sessions as session where session.id = p_session_id for update;
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = (select session.surface_id from public.qorpera_surface_sessions as session where session.id = p_session_id) for update;
	if not found then raise exception 'There is no such session' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id, true);
	if not public.qorpera_surface_is_ours_to_publish(v_surface) then
		raise exception 'This does not go live by a yes alone' using errcode = '55000', detail = 'not_ours_to_publish'; end if;
	if p_along is distinct from public.qorpera_surface_goes_along(v_surface.id) then
		raise exception 'More has come to this page since it was shown' using errcode = '55000', detail = 'more_goes_live'; end if;
	perform set_config('qorpera.yes_puts_live', jsonb_build_object('sessionId', p_session_id, 'along', p_along)::text, true);
	v_answer := public.qorpera_answer_shown_work(p_session_id, p_shown, true);
	perform set_config('qorpera.yes_puts_live', '', true);
	return v_answer;
end $$;
revoke all on function public.qorpera_yes_puts_it_live(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_yes_puts_it_live(uuid, jsonb, jsonb) to authenticated;
comment on function public.qorpera_yes_puts_it_live(uuid, jsonb, jsonb) is
	'A yes to exactly what was shown, given to a button that says it goes live, with everything else that goes live by it (p_along: change to head, from qorpera_read_goes_live). The work lands, and exactly that commit is published, whatever the page does by itself. Refused with more_goes_live where anything else would go with it, and with not_ours_to_publish where a yes alone cannot do it.';
