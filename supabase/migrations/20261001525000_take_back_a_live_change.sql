set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_read_thread(uuid,bigint,integer)') is null or to_regprocedure('public.qorpera_session_work_undone(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_read_session_page(uuid)') is null then
		raise exception '20261001525000 needs 20261001523500, 20261001523600 and 20261001524000'; end if;
end $$;

create function public.qorpera_take_back_job(p_change_id uuid)
returns public.qorpera_surface_jobs language sql stable security definer set search_path = '' as $$
	select job from public.qorpera_surface_changes as change join public.qorpera_surface_jobs as job on job.surface_id = change.surface_id and job.kind = 'undo_change'
		and job.payload ? 'takeBack' and job.payload ->> 'changeId' = change.id::text
	where change.id = p_change_id order by job.created_at desc, job.id limit 1
$$;

create function public.qorpera_change_undone(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_change.status = 'reverted' or not exists (select 1 from public.qorpera_take_back_job(p_change.id) as job where job.payload ? 'undoneMain')
		and coalesce((select revision.superseded_at is not null or revision.seq > surface.history_cursor_seq
		from public.qorpera_surface_revisions as revision join public.qorpera_surfaces as surface on surface.id = revision.surface_id
		where revision.surface_id = p_change.surface_id and p_change.id = any (revision.change_ids) order by revision.created_at desc, revision.seq desc limit 1), false)
$$;

create function public.qorpera_take_back_told(p_change_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('state', case when job.status in ('queued', 'running') then 'asked'
			when job.payload ? 'takenOutAt' then 'done'
			when job.payload ? 'undoneMain' then case when surface.publish_status = 'publishing' then 'publishing' when job.payload ? 'notBuilt' then 'not_built' else 'not_published' end
			when job.payload ? 'builtOn' then 'built_on' else 'failed' end,
		'byUserId', job.requested_by_user_id, 'at', job.created_at)
	from public.qorpera_take_back_job(p_change_id) as job join public.qorpera_surfaces as surface on surface.id = job.surface_id
$$;

create function public.qorpera_take_back_publishes(p_surface public.qorpera_surfaces, p_main text, p_user_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_queued public.qorpera_surface_jobs%rowtype; v_payload jsonb := jsonb_build_object('repositoryKey', p_surface.repository_key);
begin
	if p_surface.publish_target <> 'qorpera_edge' or not p_surface.auto_publish and exists (select 1 from public.qorpera_surface_changes as change
		where change.surface_id = p_surface.id and change.status = 'merged' and change.published_at is null) then return false; end if;
	select job.* into v_queued from public.qorpera_surface_jobs as job where job.surface_id = p_surface.id and job.kind = 'publish_surface' and job.status = 'queued'
		and not job.payload ? 'review' order by job.created_at, job.id limit 1 for update;
	-- WHY: what lands between this and the publish was not asked for here, so a page that waits for a yes is published at exactly this commit.
	if not p_surface.auto_publish and (v_queued.id is null or v_queued.payload ? 'pinnedHeadSha' or v_queued.payload ->> 'reason' = 'runtime_config_changed') and p_main <> '' then
		v_payload := v_payload || jsonb_build_object('pinnedHeadSha', p_main);
	end if;
	if v_queued.id is not null then
		update public.qorpera_surface_jobs set payload = v_payload, requested_by_user_id = p_user_id, updated_at = clock_timestamp() where id = v_queued.id;
	else
		insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload, requested_by_user_id) values (p_surface.profile_id, p_surface.id, 'publish_surface', v_payload, p_user_id);
	end if;
	update public.qorpera_surfaces set publish_status = 'publishing', last_publish_error = null, updated_at = clock_timestamp() where id = p_surface.id;
	return true;
end $$;

create function public.qorpera_take_back_leaves_history(p_surface public.qorpera_surfaces, p_change_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_gone public.qorpera_surface_revisions%rowtype; v_later uuid;
begin
	select revision.* into v_gone from public.qorpera_surface_revisions as revision where revision.surface_id = p_surface.id and revision.superseded_at is null
		and p_change_id = any (revision.change_ids) order by revision.seq desc limit 1;
	if not found then return; end if;
	-- WHY: a step applies a revision's own change, so one step forward over this one would put it live again while everything says it is taken back.
	update public.qorpera_surface_revisions set superseded_at = clock_timestamp() where id = v_gone.id;
	for v_later in select revision.id from public.qorpera_surface_revisions as revision where revision.surface_id = p_surface.id and revision.superseded_at is null
		and revision.seq > v_gone.seq order by revision.seq loop
		update public.qorpera_surface_revisions set seq = seq - 1 where id = v_later;
	end loop;
	update public.qorpera_surfaces set history_cursor_seq = history_cursor_seq - 1 where id = p_surface.id and history_cursor_seq >= v_gone.seq;
end $$;

create function public.qorpera_take_back_landed(p_job_id uuid, p_main_before text, p_main_after text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_job public.qorpera_surface_jobs%rowtype; v_surface public.qorpera_surfaces%rowtype;
begin
	update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('undoneFrom', coalesce(p_main_before, ''), 'undoneMain', coalesce(p_main_after, '')) where id = p_job_id returning * into v_job;
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_job.surface_id for update;
	perform public.qorpera_take_back_leaves_history(v_surface, (v_job.payload ->> 'changeId')::uuid);
	perform public.qorpera_take_back_publishes(v_surface, coalesce(p_main_after, ''), v_job.requested_by_user_id);
end $$;

create function public.qorpera_take_backs_out(p_publish public.qorpera_surface_jobs, p_head text, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_pinned constant boolean := nullif(p_publish.payload ->> 'pinnedHeadSha', '') is not null;
	v_job public.qorpera_surface_jobs%rowtype;
	v_until timestamptz;
begin
	select max(job.completed_at) into v_until from public.qorpera_surface_jobs as job where job.surface_id = p_publish.surface_id and job.kind = 'undo_change' and job.status = 'completed'
		and job.payload ->> 'undoneMain' = p_head;
	if not v_pinned then v_until := greatest(v_until, coalesce((p_publish.payload ->> 'claimedAt')::timestamptz, p_publish.created_at)); end if;
	for v_job in select job.* from public.qorpera_surface_jobs as job where job.surface_id = p_publish.surface_id and job.kind = 'undo_change' and job.status = 'completed'
		and job.payload ? 'undoneMain' and not job.payload ? 'takenOutAt' order by job.completed_at, job.id for update loop
		if v_job.completed_at > v_until or v_until is null then continue; end if;
		update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('takenOutAt', p_at) where id = v_job.id;
		update public.qorpera_surface_changes set status = 'reverted', resolved_at = p_at where id = (v_job.payload ->> 'changeId')::uuid and status = 'merged';
		-- WHY: a refresh of the page publishes published_head_sha again, and with the old one it would bring back what was taken out.
		if v_pinned then update public.qorpera_surfaces set published_head_sha = p_head where id = p_publish.surface_id; end if;
	end loop;
end $$;

create function public.qorpera_take_back_not_built()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_job public.qorpera_surface_jobs%rowtype; v_hand_in public.qorpera_thread_hand_ins%rowtype; v_outside text; v_said text := btrim(substr(new.error_detail, strpos(new.error_detail, E'\n') + 1));
begin
	-- WHY: a build that was only dropped for a newer one fails its publish with the same code, and that is not the website's fault.
	if exists (select 1 from public.qorpera_surface_preview_builds as build where build.id = new.build_id and build.state <> 'failed') then return null; end if;
	-- WHY: only when the page outside stands right before the undoing, and what failed is exactly the undoing, is the undoing what broke the build.
	select surface.published_head_sha into v_outside from public.qorpera_surfaces as surface where surface.id = new.surface_id;
	for v_job in select job.* from public.qorpera_surface_jobs as job where job.surface_id = new.surface_id and job.kind = 'undo_change' and job.status = 'completed'
		and not job.payload ? 'takenOutAt' and not job.payload ? 'notBuilt' and job.payload ->> 'undoneFrom' = v_outside
		and job.payload ->> 'undoneMain' = coalesce(nullif(new.payload ->> 'pinnedHeadSha', ''), new.payload ->> 'liveHeadSha')
		order by job.completed_at, job.id for update loop
		update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('notBuilt', left(v_said, 1000)) where id = v_job.id;
		select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.change_id = (v_job.payload ->> 'changeId')::uuid order by hand_in.changed_at desc limit 1;
		if found then
			perform public.qorpera_thread_platform_says(v_hand_in.thread_id, 'sent_back', 'A member took "' || v_hand_in.title || '" back. It is out of the code, but the website cannot be built without it, '
				|| 'so the page outside still has it. Make the website build without it, and hand that in. The build said: ' || left(v_said, 1000), v_hand_in.id, true, true, v_hand_in.title, v_said);
		end if;
	end loop;
	return null;
end $$;
create trigger qorpera_surface_jobs_take_back_not_built after update of status on public.qorpera_surface_jobs for each row
	when (new.kind = 'publish_surface' and new.status = 'failed' and old.status is distinct from 'failed' and new.error_detail ~ '^PREVIEW_BUILD_(FAILED|TOO_LARGE)\M')
	execute function public.qorpera_take_back_not_built();

-- WHY: null when newer work might be built on the change: it touched the same files, or the way from the change to what is live is not known in full.
create function public.qorpera_nothing_built_on(p_change public.qorpera_surface_changes, p_live_head text)
returns boolean language sql stable security definer set search_path = '' as $$
	with recursive link as materialized (
		select piece.was, piece.became, bool_or(cardinality(piece.paths) not between 1 and 499 or piece.paths && p_change.affected_paths) as touches
		from (select change.landed_main_before as was, change.landed_main_after as became, coalesce(change.affected_paths, '{}') as paths
				from public.qorpera_surface_changes as change where change.surface_id = p_change.surface_id and change.landed_main_before <> change.landed_main_after
			union all select job.payload ->> 'undoneFrom', job.payload ->> 'undoneMain', coalesce(change.affected_paths, '{}')
				from public.qorpera_surface_jobs as job join public.qorpera_surface_changes as change on change.id::text = job.payload ->> 'changeId'
				where job.surface_id = p_change.surface_id and job.kind = 'undo_change' and job.status = 'completed' and job.payload ->> 'undoneFrom' <> job.payload ->> 'undoneMain') as piece
		group by piece.was, piece.became
	), walk as (
		select p_change.landed_main_after as at, coalesce(cardinality(p_change.affected_paths), 0) not between 1 and 499 as touches, 0 as steps
		union all select link.became, walk.touches or link.touches, walk.steps + 1 from walk join link on link.was = walk.at where walk.at <> p_live_head and not walk.touches and walk.steps < 500
	)
	select true from walk where walk.at = p_live_head and (not walk.touches or walk.steps = 0) limit 1
$$;

create function public.qorpera_surface_has_a_server(p_surface public.qorpera_surfaces)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_company_sites as site join public.qorpera_company_site_deployments as deployment on deployment.id = site.live_deployment_id where site.id = p_surface.site_id and deployment.kind <> 'static')
$$;

create function public.qorpera_surface_is_built(p_surface public.qorpera_surfaces)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_preview_builds as build where build.surface_id = p_surface.id) or public.qorpera_surface_has_a_server(p_surface)
$$;

create function public.qorpera_changes_what_is_saved(p_change public.qorpera_surface_changes)
returns boolean language sql immutable set search_path = '' as $$
	select coalesce(cardinality(p_change.affected_paths), 0) not between 1 and 499 or exists (select 1 from unnest(p_change.affected_paths) as path where path ~* '(^|/)(migrations?|data|db|database|prisma|drizzle|seeds?)/|\.(sql|sqlite3?|db)$')
$$;

create function public.qorpera_changes_how_it_is_built(p_change public.qorpera_surface_changes)
returns boolean language sql immutable set search_path = '' as $$
	select coalesce(cardinality(p_change.affected_paths), 0) not between 1 and 499 or exists (select 1 from unnest(p_change.affected_paths) as path where path ~ '(^|/)(package\.json|Dockerfile|\.qorpera/checks\.json)$')
$$;

-- WHY: null where no number holds: nothing published for a day, a website that is built and was not built for a day, or one whose way of being built has changed since.
create function public.qorpera_publish_takes_seconds(p_surface public.qorpera_surfaces)
returns integer language sql stable security definer set search_path = '' as $$
	with last as materialized (
		select job.created_at, job.completed_at from public.qorpera_surface_jobs as job
		where job.surface_id = p_surface.id and job.kind = 'publish_surface' and job.status = 'completed' and job.completed_at > clock_timestamp() - interval '1 day' and job.payload ->> 'reason' is distinct from 'runtime_config_changed'
		order by job.completed_at desc limit 5
	), build as materialized (
		select made.finished_at, extract(epoch from (made.finished_at - made.queued_at)) as took from public.qorpera_surface_preview_builds as made
		where made.surface_id = p_surface.id and made.state = 'built' and made.finished_at >= made.queued_at and made.finished_at > clock_timestamp() - interval '1 day'
	), took as (
		select extract(epoch from (last.completed_at - last.created_at)) + case when not exists (select 1 from public.qorpera_surface_preview_builds as ever where ever.surface_id = p_surface.id)
			or exists (select 1 from build where build.finished_at > last.created_at and build.finished_at <= last.completed_at) then 0 else (select max(build.took) from build) end as seconds
		from last
	)
	select ceil(max(took.seconds))::integer from took
	having count(*) = count(took.seconds) and not exists (select 1 from public.qorpera_surface_changes as change where change.surface_id = p_surface.id and change.status = 'merged'
		and change.resolved_at > (select max(last.completed_at) from last) and public.qorpera_changes_how_it_is_built(change))
$$;

create function public.qorpera_one_press_takes_back(p_change_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_change public.qorpera_surface_changes%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_last public.qorpera_surface_jobs%rowtype;
	v_told text;
	v_with text;
	v_why text;
	v_seconds integer;
	v_newest boolean;
	v_server boolean;
begin
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = p_change_id;
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_change.surface_id;
	v_last := public.qorpera_take_back_job(p_change_id);
	v_told := public.qorpera_take_back_told(p_change_id) ->> 'state';
	select string_agg(change.title, ', ' order by change.seq) into v_with from public.qorpera_surface_changes as change
	where change.surface_id = v_surface.id and change.id <> v_change.id and change.status = 'merged'
		and change.landed_main_before = v_change.landed_main_before and change.landed_main_after = v_change.landed_main_after;
	v_why := case
		when v_surface.publish_target is distinct from 'qorpera_edge' then 'own_host'
		when v_surface.status <> 'active' or v_surface.source_kind <> 'code_repo' or v_surface.repository_key is null or v_change.kind <> 'git_range' then 'not_by_itself'
		when v_change.status <> 'merged' or v_change.published_at is null or v_told = 'done' or public.qorpera_change_undone(v_change) then 'not_live'
		when v_change.landed_main_before is null or v_change.landed_main_after is null or v_change.landed_main_before = v_change.landed_main_after then 'not_by_itself'
		when v_with is not null then 'went_together'
		when v_told in ('asked', 'publishing') then 'under_way'
		when not v_surface.auto_publish and exists (select 1 from public.qorpera_surface_changes as change
			where change.surface_id = v_surface.id and change.status = 'merged' and change.published_at is null) then 'others_wait'
		when v_told = 'built_on' and v_last.payload ->> 'builtOnHead' = v_surface.live_head_sha then 'built_on' end;
	if v_why is not null then return jsonb_build_object('answer', 'no', 'why', v_why, 'with', left(v_with, 400), 'seconds', null, 'clean', false, 'saved', false); end if;
	v_seconds := case when not public.qorpera_changes_how_it_is_built(v_change) then public.qorpera_publish_takes_seconds(v_surface) end;
	v_newest := v_change.landed_main_after = v_surface.live_head_sha;
	v_server := public.qorpera_surface_has_a_server(v_surface);
	v_why := case
		when public.qorpera_surface_company_paused(v_surface.profile_id) then 'paused'
		when v_told in ('not_published', 'not_built') then v_told
		when v_newest is not true and (public.qorpera_surface_is_built(v_surface) or public.qorpera_nothing_built_on(v_change, v_surface.live_head_sha) is not true) then 'later_work'
		when public.qorpera_company_coding_at_zero(v_surface.profile_id, clock_timestamp()) and exists (select 1 from public.qorpera_surface_preview_builds as build where build.surface_id = v_surface.id) then 'no_hours'
		when exists (select 1 from public.qorpera_surface_jobs as job where job.surface_id = v_surface.id and job.status in ('queued', 'running')
			and job.kind in ('land_change', 'undo_change', 'restore_history', 'publish_surface')) then 'busy'
		when v_seconds is null then 'time_unknown'
		when v_seconds >= 60 then 'slow' end;
	return jsonb_build_object('answer', case when v_why is null then 'yes' else 'tries' end, 'why', v_why, 'with', null, 'seconds', v_seconds, 'clean', v_why is null and v_newest and not v_server, 'saved', v_server and public.qorpera_changes_what_is_saved(v_change));
end $$;

create function public.qorpera_take_back_change(p_change_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_change public.qorpera_surface_changes%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_user uuid;
	v_told jsonb;
	v_can jsonb;
begin
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = p_change_id;
	if not found then raise exception 'There is no such change' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_change.profile_id, true);
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_change.surface_id for update;
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = p_change_id;
	v_told := public.qorpera_take_back_told(p_change_id);
	if v_told ->> 'state' in ('asked', 'publishing', 'done') then return v_told; end if;
	v_can := public.qorpera_one_press_takes_back(p_change_id);
	if v_can ->> 'answer' = 'no' then
		raise exception '%', case v_can ->> 'why'
			when 'own_host' then 'This website stands on a host of its own, where every publishing is looked through first'
			when 'not_live' then 'Only what is live can be taken back this way'
			when 'went_together' then 'It went live in one piece with: ' || (v_can ->> 'with')
			when 'others_wait' then 'Something else is approved and not live yet, and it would go live with this'
			when 'built_on' then 'Something newer is built on this'
			else 'Qorpera cannot take this one change out by itself' end using errcode = '55000', detail = v_can ->> 'why'; end if;
	if v_told ->> 'state' in ('not_published', 'not_built') then
		perform public.qorpera_take_back_publishes(v_surface, (public.qorpera_take_back_job(p_change_id)).payload ->> 'undoneMain', v_user);
		return public.qorpera_take_back_told(p_change_id);
	end if;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload, requested_by_user_id)
	values (v_change.profile_id, v_surface.id, 'undo_change', jsonb_build_object('takeBack', true, 'changeId', v_change.id,
		'landedMainBefore', v_change.landed_main_before, 'landedMainAfter', v_change.landed_main_after), v_user);
	return public.qorpera_take_back_told(p_change_id);
end $$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches text[][] := array[
	array[$patch$public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)$patch$, $patch$	), step as materialized (
		select surface.id as surface_id, surface.site_id, surface.slug, surface.title, surface.own_host, job.completed_at as at, job.payload ->> 'direction' = 'back' as back,
			job.requested_by_user_id as by_user_id, case when surface.own_host
				then exists (select 1 from public.qorpera_surface_jobs as sent where sent.surface_id = surface.id and sent.kind = 'publish_surface'
					and sent.status = 'completed' and sent.completed_at >= job.completed_at and sent.completed_at <= p_to)
				else exists (select 1 from public.qorpera_company_site_versions as version where version.site_id = surface.site_id
						and version.published_at >= job.completed_at and version.published_at <= p_to)
					or exists (select 1 from public.qorpera_company_site_deployments as deployment where deployment.site_id = surface.site_id
						and deployment.live_at >= job.completed_at and deployment.live_at <= p_to)
					or exists (select 1 from public.qorpera_company_sites as app where app.id = surface.site_id and app.kind = 'app'
						and app.published_at >= job.completed_at and app.published_at <= p_to) end as reached,
			(select revision.title from public.qorpera_surface_revisions as revision where revision.id::text = job.payload ->> 'revisionId') as what
		from surface join public.qorpera_surface_jobs as job on job.surface_id = surface.id and job.kind = 'restore_history' and job.status = 'completed'
			and job.completed_at > p_from - interval '1 hour' and job.completed_at <= p_to
$patch$, $patch$	), published as materialized (
		select surface.id as surface_id, job.completed_at as at from surface join public.qorpera_surface_jobs as job on surface.own_host and job.surface_id = surface.id
			and job.kind = 'publish_surface' and job.status = 'completed' and job.completed_at > p_from - interval '1 hour' and job.completed_at <= p_to
		union all select surface.id, version.published_at from surface join public.qorpera_company_site_versions as version on not surface.own_host and version.site_id = surface.site_id
			and version.published_at > p_from - interval '1 hour' and version.published_at <= p_to
		union all select surface.id, deployment.live_at from surface join public.qorpera_company_site_deployments as deployment on not surface.own_host and deployment.site_id = surface.site_id
			and deployment.live_at > p_from - interval '1 hour' and deployment.live_at <= p_to
		union all select surface.id, app.published_at from surface join public.qorpera_company_sites as app on not surface.own_host and app.id = surface.site_id and app.kind = 'app'
			and app.published_at > p_from - interval '1 hour' and app.published_at <= p_to
	), moved as materialized (
		select surface.id as surface_id, surface.site_id, surface.slug, surface.title, surface.own_host, job.completed_at as at, job.payload ->> 'direction' is distinct from 'forward' as back,
			job.requested_by_user_id as by_user_id, coalesce(job.payload ->> 'revisionId', job.payload ->> 'changeId') as moves, case job.kind
				when 'undo_change' then (select change.title from public.qorpera_surface_changes as change where change.id::text = job.payload ->> 'changeId')
				else (select revision.title from public.qorpera_surface_revisions as revision where revision.id::text = job.payload ->> 'revisionId') end as what,
			(select min(published.at) from published where published.surface_id = surface.id and published.at >= job.completed_at) as out_at
		from surface join public.qorpera_surface_jobs as job on job.surface_id = surface.id and job.status = 'completed'
			and (job.kind = 'restore_history' or job.kind = 'undo_change' and job.payload ? 'takenOutAt')
			and job.completed_at > p_from - interval '1 hour' and job.completed_at <= p_to
	), step as materialized (
		select moved.*, moved.out_at is not null and count(*) over same % 2 = 1 and row_number() over (partition by moved.surface_id, moved.moves, moved.out_at order by moved.at desc) = 1 as reached
		from moved window same as (partition by moved.surface_id, moved.moves, moved.out_at)
$patch$],
	array[$patch$public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)$patch$, $patch$public.qorpera_change_has_a_yes(change) as said_yes
$patch$, $patch$public.qorpera_change_has_a_yes(change) as said_yes, public.qorpera_change_undone(change) as undone
$patch$],
	array[$patch$public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)$patch$, $patch$ and not public.qorpera_session_work_undone(out.surface_id, out.session_id)$patch$, $patch$$patch$],
	array[$patch$public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)$patch$, $patch$			group by item.id, item.says, item.number) as entry), '[]'::jsonb),$patch$, $patch$			group by item.id, item.says, item.number having not bool_or(out.undone)) as entry), '[]'::jsonb),$patch$],
	array[$patch$public.qorpera_company_made(uuid,timestamptz)$patch$, $patch$public.qorpera_session_work_undone(item.id, change.session_id)$patch$, $patch$public.qorpera_change_undone(change)$patch$],
	array[$patch$public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)$patch$, $patch$			update public.qorpera_surface_changes
			set landed_main_before = null, landed_main_after = null
			where id = any(v_change_ids)
				and surface_id = v_job.surface_id;
		elsif p_status in ('conflicted', 'failed') then
$patch$, $patch$			if v_job.payload ? 'takeBack' then
				perform public.qorpera_take_back_landed(v_job.id, coalesce(p_main_before, v_surface.live_head_sha), p_main_after);
			else
				update public.qorpera_surface_changes
				set landed_main_before = null, landed_main_after = null
				where id = any(v_change_ids)
					and surface_id = v_job.surface_id;
			end if;
		elsif v_job.payload ? 'takeBack' then
			if p_status = 'conflicted' then
				update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('builtOn', to_jsonb(coalesce(p_conflict_paths, '{}')), 'builtOnHead', v_surface.live_head_sha) where id = v_job.id;
			end if;
		elsif p_status in ('conflicted', 'failed') then
$patch$],
	array[$patch$public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamptz)$patch$, $patch$	if nullif(p_job.payload ->> 'pinnedHeadSha', '') is not null then
$patch$, $patch$	perform public.qorpera_take_backs_out(p_job, coalesce(nullif(btrim(coalesce(p_published_head_sha, '')), ''), v_surface.live_head_sha), p_now);

	if nullif(p_job.payload ->> 'pinnedHeadSha', '') is not null then
$patch$],
	array[$patch$public.qorpera_read_thread(uuid,bigint,integer)$patch$, $patch$'mayDecide', hand_in.state = 'waiting' and v_editor,$patch$, $patch$'mayDecide', hand_in.state = 'waiting' and v_editor, 'takeBack', public.qorpera_take_back_told(hand_in.change_id),
				'takesBack', case when hand_in.state = 'live' and v_editor then public.qorpera_one_press_takes_back(hand_in.change_id) end,$patch$],
	array[$patch$public.qorpera_read_session_page(uuid)$patch$, $patch$'yesBy', case when public.qorpera_change_has_a_yes(change) then change.approved_by_user_id end)$patch$, $patch$'yesBy', case when public.qorpera_change_has_a_yes(change) then change.approved_by_user_id end, 'takeBack', public.qorpera_take_back_told(change.id),
				'takesBack', case when change.status = 'merged' and change.published_at is not null then public.qorpera_one_press_takes_back(change.id) end)$patch$],
	array[$patch$public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)$patch$, $patch$		select j.id, surf.live_head_sha,
			case when j.payload ? 'review' then$patch$, $patch$		select j.id, surf.live_head_sha,
			case when j.payload ->> 'reason' = 'runtime_config_changed' then coalesce(surf.published_head_sha, '') else nullif(j.payload ->> 'pinnedHeadSha', '') end as shown_head_sha,
			case when j.payload ->> 'reason' = 'runtime_config_changed' then surf.publish_target = 'qorpera_edge' and nullif(btrim(coalesce(surf.published_head_sha, '')), '') is not null
			when j.payload ? 'review' then$patch$],
	array[$patch$public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)$patch$, $patch$					'liveHeadSha', coalesce(nullif(j.payload ->> 'pinnedHeadSha', ''), picked.live_head_sha, nullif(j.payload ->> 'liveHeadSha', ''))$patch$,
		$patch$					'pinnedHeadSha', picked.shown_head_sha,
					'liveHeadSha', coalesce(picked.shown_head_sha, picked.live_head_sha, nullif(j.payload ->> 'liveHeadSha', ''))$patch$],
	array[$patch$public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)$patch$, $patch$						when nullif(j.payload ->> 'pinnedHeadSha', '') is not null then '[]'::jsonb$patch$, $patch$						when picked.shown_head_sha is not null then '[]'::jsonb$patch$],
	array[$patch$public.qorpera_surface_trigger_runtime_refresh(uuid,uuid)$patch$, $patch$			if nullif(v_queued_job.payload ->> 'pinnedHeadSha', '') is not null then
				update public.qorpera_surface_jobs
				set
					payload = jsonb_build_object(
						'repositoryKey', v_surface.repository_key,
						'pinnedHeadSha', v_surface.published_head_sha,
						'reason', 'runtime_config_changed'
					),
					requested_by_user_id = coalesce(p_requested_by_user_id, requested_by_user_id),
					updated_at = v_now
				where id = v_queued_job.id;
			else
				update public.qorpera_surface_jobs
				set updated_at = v_now
				where id = v_queued_job.id;
			end if;
$patch$, $patch$			update public.qorpera_surface_jobs set updated_at = v_now where id = v_queued_job.id;
$patch$],
	array[$patch$public.qorpera_surface_trigger_runtime_refresh(uuid,uuid)$patch$, $patch$					'pinnedHeadSha', v_surface.published_head_sha,
$patch$, $patch$$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001525000: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;
drop function public.qorpera_session_work_undone(uuid, uuid);

revoke all on function public.qorpera_change_undone(public.qorpera_surface_changes), public.qorpera_take_back_job(uuid), public.qorpera_take_back_told(uuid),
	public.qorpera_take_back_publishes(public.qorpera_surfaces, text, uuid), public.qorpera_take_back_leaves_history(public.qorpera_surfaces, uuid),
	public.qorpera_take_back_landed(uuid, text, text), public.qorpera_take_backs_out(public.qorpera_surface_jobs, text, timestamptz), public.qorpera_take_back_not_built(),
	public.qorpera_nothing_built_on(public.qorpera_surface_changes, text), public.qorpera_one_press_takes_back(uuid), public.qorpera_publish_takes_seconds(public.qorpera_surfaces), public.qorpera_surface_is_built(public.qorpera_surfaces), public.qorpera_surface_has_a_server(public.qorpera_surfaces), public.qorpera_changes_what_is_saved(public.qorpera_surface_changes), public.qorpera_changes_how_it_is_built(public.qorpera_surface_changes),
	public.qorpera_take_back_change(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_take_back_change(uuid) to authenticated;
comment on function public.qorpera_one_press_takes_back(uuid) is
	'20261001525000: would one press take this change back at once, now? answer yes; tries, when a press is taken but why says what may stand in its way; or no, with why. '
	'The reasons of its kind come before not_live, so not_live says that only its being live is missing. The press itself asks this and refuses only on no.'
	' clean is stricter, for a rule and not for a person: yes, and nothing at all has landed since. On a plain website a yes can leave something later without a file it uses. '
	'It is never true for a website with a server of its own: a change may have rewritten what is saved there, and that does not come back with the code. saved says that this change touches such data.';
comment on function public.qorpera_take_back_change(uuid) is
	'20261001525000: takes exactly one live change out of the code and off the page outside. Later work stays; where it was built on this change nothing is '
	'written. Asked again, or by two at once, it is one undoing. The change is reverted only when the page outside has been published without it.';
