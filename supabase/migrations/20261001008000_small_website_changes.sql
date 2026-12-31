set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_small_changes') is not null then
		raise exception '20261001008000_small_website_changes is already applied'; end if;
	if to_regprocedure('public.qorpera_surface_session_decide_yes()') is null
		or to_regprocedure('public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)') is null
		or to_regprocedure('public.qorpera_native_surface_review_turn(jsonb,uuid,text,text)') is null
		or to_regprocedure('public.qorpera_website_surface(public.qorpera_surfaces)') is null
		or to_regprocedure('public.qorpera_surface_turn_asked_by(public.qorpera_surface_sessions)') is null then
		raise exception '20261001008000 needs 20260930981000, 20260930986000 and 20261001007000'; end if;
end $$;

create table public.qorpera_small_change_companies (
	profile_id uuid primary key references public.qorpera_profiles(id) on delete cascade,
	per_day integer not null default 3 check (per_day between 1 and 5),
	off_at timestamptz,
	enabled_at timestamptz not null default clock_timestamp()
);

alter table public.qorpera_surfaces add column small_changes_held_at timestamptz;

create table public.qorpera_small_changes (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	session_id uuid not null references public.qorpera_surface_sessions(id) on delete cascade,
	change_ids uuid[] not null check (cardinality(change_ids) between 1 and 10),
	head_shas text[] not null,
	base_sha text not null check (base_sha ~ '^[0-9a-f]{40}$'),
	state text not null default 'judging'
		check (state in ('judging', 'looking', 'landing', 'landed', 'published', 'undoing', 'reverted', 'undone', 'waits')),
	reason text check (char_length(reason) <= 40),
	detail text check (char_length(detail) <= 1000),
	shown jsonb,
	manifest_sha256 text check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
	escalation_id uuid,
	main_after text check (main_after ~ '^[0-9a-f]{40}$'),
	undone_by_user_id uuid references auth.users(id) on delete set null,
	created_at timestamptz not null default clock_timestamp(),
	landed_at timestamptz,
	published_at timestamptz,
	undone_at timestamptz
);
create unique index qorpera_small_changes_one_at_a_time on public.qorpera_small_changes(surface_id)
	where state in ('judging', 'looking', 'landing', 'landed');
create index qorpera_small_changes_surface on public.qorpera_small_changes(surface_id, landed_at desc);
create index qorpera_small_changes_session on public.qorpera_small_changes(session_id, created_at desc);
create index qorpera_small_changes_escalation on public.qorpera_small_changes(escalation_id) where escalation_id is not null;

alter table public.qorpera_small_change_companies enable row level security;
alter table public.qorpera_small_changes enable row level security;
revoke all on public.qorpera_small_change_companies, public.qorpera_small_changes
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_small_change_live_manifest(p_surface public.qorpera_surfaces)
returns text language sql stable security definer set search_path = '' as $$
	select deployment.manifest_sha256
	from public.qorpera_company_sites as site
	join public.qorpera_company_site_deployments as deployment on deployment.id = site.live_deployment_id and deployment.site_id = site.id
	where site.id = p_surface.site_id and site.current_version_id = deployment.version_id
		and site.taken_down_at is null and deployment.kind = 'static' and deployment.state = 'live'
$$;

create function public.qorpera_small_change_own_work(p_session public.qorpera_surface_sessions)
returns boolean language sql stable security definer set search_path = '' as $$
	select not p_session.is_internal and p_session.origin_kind in ('cofounder', 'automation')
		and p_session.turn_member_initiated is distinct from true
		and (public.qorpera_surface_turn_asked_by(p_session) is null
			or (p_session.turn_member_initiated is null and coalesce(p_session.origin_ref ? 'automationId', false)))
		and p_session.mission_id is null and p_session.exploration_id is null
		and not exists (select 1 from public.qorpera_surface_session_messages as message
			where message.session_id = p_session.id and message.author_kind = 'member')
$$;

create function public.qorpera_small_change_stop(p_surface public.qorpera_surfaces, p_session public.qorpera_surface_sessions)
returns text language sql stable security definer set search_path = '' as $$
	select case
		when company.profile_id is null or company.off_at is not null then 'off'
		when p_surface.small_changes_held_at is not null then 'held'
		when p_surface.status <> 'active' or p_surface.surface_kind is distinct from 'website'
			or not public.qorpera_website_surface(p_surface) or p_surface.source_kind <> 'code_repo'
			or p_surface.repository_key is null or p_surface.publish_target <> 'qorpera_edge'
			or p_surface.external_host_url is not null or p_surface.applies_directly then 'site'
		when public.qorpera_small_change_live_manifest(p_surface) is null then 'not_live'
		when coalesce(p_surface.live_head_sha, '') !~ '^[0-9a-f]{40}$'
			or p_surface.published_head_sha is distinct from p_surface.live_head_sha
			or p_surface.unpublished_change_count <> 0 or p_surface.publish_status is distinct from 'idle' then 'unpublished_work'
		when p_session.state <> 'ready' or p_session.question is not null or p_session.pending_steer
			or p_session.has_active_chat or p_session.applies_directly or not public.qorpera_small_change_own_work(p_session) then 'session'
		when public.qorpera_surface_approval_block(p_session, null) is not null then 'verification'
		when exists (select 1 from public.qorpera_surface_changes as change
			where change.session_id = p_session.id and change.status <> 'discarded'
				and (change.status <> 'staged' or change.kind <> 'git_range' or change.option_group_key is not null
					or change.parent_sha is null or change.head_sha is null
					or cardinality(change.depends_on_change_ids) > 0)) then 'changes'
		when exists (select 1 from public.qorpera_surface_jobs as job
			where job.surface_id = p_surface.id and job.kind <> 'cleanup_session' and job.status in ('queued', 'running')) then 'busy'
		when (select count(*) from public.qorpera_small_changes as earlier
			where earlier.surface_id = p_surface.id and earlier.landed_at > clock_timestamp() - interval '24 hours') >= company.per_day
			then 'enough_today'
		when public.qorpera_surface_company_paused(p_surface.profile_id) then 'paused'
	end
	from (select 1) as one
	left join public.qorpera_small_change_companies as company on company.profile_id = p_surface.profile_id
$$;

create function public.qorpera_small_change_waits(p_id uuid, p_reason text, p_detail text default null)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_small_changes set state = 'waits', reason = left(p_reason, 40), detail = left(p_detail, 1000), shown = null
	where id = p_id
$$;

create function public.qorpera_small_change_open(p_session_id uuid, out change_ids uuid[], out head_shas text[], out ranges jsonb)
language sql stable security definer set search_path = '' as $$
	select array_agg(change.id order by change.seq, change.id), array_agg(change.head_sha order by change.seq, change.id),
		jsonb_agg(jsonb_build_object('changeId', change.id, 'parentSha', change.parent_sha, 'headSha', change.head_sha)
			order by change.seq, change.id)
	from public.qorpera_surface_changes as change
	where change.session_id = p_session_id and change.status = 'staged'
$$;

create function public.qorpera_small_change_still(p_row public.qorpera_small_changes)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype; v_surface public.qorpera_surfaces%rowtype; v_open record; v_stop text;
begin
	select * into v_session from public.qorpera_surface_sessions where id = p_row.session_id for update;
	select * into v_surface from public.qorpera_surfaces where id = p_row.surface_id for update;
	v_stop := public.qorpera_small_change_stop(v_surface, v_session);
	if v_stop is not null then return v_stop; end if;
	select * into v_open from public.qorpera_small_change_open(p_row.session_id);
	if v_surface.live_head_sha <> p_row.base_sha or v_open.change_ids is distinct from p_row.change_ids
		or v_open.head_shas is distinct from p_row.head_shas then return 'moved'; end if;
	return null;
end $$;

create function public.qorpera_consider_small_change(p_session_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype; v_surface public.qorpera_surfaces%rowtype; v_open record; v_id uuid;
begin
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id;
	if not exists (select 1 from public.qorpera_small_change_companies
		where profile_id = v_session.profile_id and off_at is null) then return; end if;
	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
	perform public.qorpera_small_change_waits(late.id, 'late') from public.qorpera_small_changes as late
	where late.surface_id = v_surface.id and late.state in ('judging', 'looking')
		and late.created_at < clock_timestamp() - interval '2 hours';
	if public.qorpera_small_change_stop(v_surface, v_session) is not null then return; end if;
	select * into v_open from public.qorpera_small_change_open(p_session_id);
	if coalesce(cardinality(v_open.change_ids), 0) not between 1 and 10 then return; end if;
	insert into public.qorpera_small_changes(profile_id, surface_id, session_id, change_ids, head_shas, base_sha)
	values (v_surface.profile_id, v_surface.id, p_session_id, v_open.change_ids, v_open.head_shas, v_surface.live_head_sha)
	on conflict do nothing returning id into v_id;
	if v_id is null then return; end if;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload)
	values (v_surface.profile_id, v_surface.id, 'land_change', jsonb_build_object('changeIds', '[]'::jsonb, 'smallChange',
		jsonb_build_object('id', v_id, 'baseSha', v_surface.live_head_sha, 'changes', v_open.ranges,
			'liveManifestSha256', public.qorpera_small_change_live_manifest(v_surface))));
exception when others then
	raise warning 'qorpera_consider_small_change: % (%)', sqlerrm, sqlstate;
end $$;

create function public.qorpera_surface_small_change_judged(p_job_id uuid, p_lease_token uuid, p_judgement jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_job public.qorpera_surface_jobs%rowtype; v_row public.qorpera_small_changes%rowtype; v_stop text; v_escalation uuid;
begin
	select * into v_job from public.qorpera_surface_jobs where id = p_job_id for update;
	if v_job.id is null or v_job.kind <> 'land_change' or not v_job.payload ? 'smallChange' then
		raise exception 'Small change job not found' using errcode = 'P0002'; end if;
	if v_job.status <> 'running' or p_lease_token is null or v_job.lease_token is distinct from p_lease_token then
		raise exception 'Surface job is not running for this worker' using errcode = '55000'; end if;
	if jsonb_typeof(p_judgement -> 'small') is distinct from 'boolean' or octet_length(p_judgement::text) > 262144
		or ((p_judgement ->> 'small')::boolean and (coalesce(p_judgement ->> 'manifestSha256', '') !~ '^[0-9a-f]{64}$'
			or jsonb_typeof(p_judgement -> 'passages') is distinct from 'array'
			or jsonb_typeof(p_judgement -> 'pages') is distinct from 'array')) then
		raise exception 'Invalid small change judgement' using errcode = '22023'; end if;
	update public.qorpera_surface_jobs set status = 'completed', lease_expires_at = null, lease_token = null,
		completed_at = clock_timestamp(), updated_at = clock_timestamp() where id = v_job.id;
	select * into v_row from public.qorpera_small_changes where id = (v_job.payload #>> '{smallChange,id}')::uuid;
	if v_row.state is distinct from 'judging' then return jsonb_build_object('state', v_row.state); end if;
	if not (p_judgement ->> 'small')::boolean then
		perform public.qorpera_small_change_waits(v_row.id, coalesce(p_judgement ->> 'reason', 'unknown'), p_judgement ->> 'detail');
		return jsonb_build_object('state', 'waits');
	end if;
	v_stop := public.qorpera_small_change_still(v_row);
	if v_stop is null then
		v_escalation := public.qorpera_surface_emit_cofounder_escalation(v_row.session_id, 'verification_requested',
			'A small wording change on a live website is about to go out without a member''s yes. Look at it once and say if it must wait.', null);
		if not exists (select 1 from public.qorpera_surface_escalations where id = v_escalation and wake_id is not null) then
			v_stop := 'no_look'; end if;
	end if;
	if v_stop is not null then
		perform public.qorpera_small_change_waits(v_row.id, v_stop);
		return jsonb_build_object('state', 'waits');
	end if;
	update public.qorpera_small_changes set state = 'looking', escalation_id = v_escalation,
		manifest_sha256 = p_judgement ->> 'manifestSha256',
		shown = jsonb_build_object('passages', p_judgement -> 'passages', 'pages', p_judgement -> 'pages')
	where id = v_row.id;
	return jsonb_build_object('state', 'looking');
end $$;

create function public.qorpera_small_change_look(p_run public.qorpera_execution_runs, p_session_id uuid, p_verdict text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_row public.qorpera_small_changes%rowtype; v_stop text;
begin
	select small.* into v_row from public.qorpera_small_changes as small
	join public.qorpera_surface_escalations as escalation on escalation.id = small.escalation_id and escalation.resolved_at is null
	join public.qorpera_wake_occurrences as wake on wake.id = escalation.wake_id and wake.run_id = p_run.id
		and wake.staff_agent_id = p_run.staff_agent_id
	where small.session_id = p_session_id and small.profile_id = p_run.profile_id and small.state = 'looking';
	if not found then return null; end if;
	update public.qorpera_surface_escalations set resolved_at = clock_timestamp() where id = v_row.escalation_id;
	if p_verdict = 'revise' then
		perform public.qorpera_small_change_waits(v_row.id, 'look', btrim(p_feedback));
		return jsonb_build_object('state', 'ready');
	end if;
	v_stop := public.qorpera_small_change_still(v_row);
	if v_stop is not null then
		perform public.qorpera_small_change_waits(v_row.id, v_stop);
		return jsonb_build_object('state', 'ready');
	end if;
	update public.qorpera_surface_changes set status = 'merging', conflict_paths = null where id = any(v_row.change_ids);
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload)
	values (v_row.profile_id, v_row.surface_id, v_row.session_id, 'land_change', jsonb_build_object(
		'changeIds', to_jsonb(v_row.change_ids), 'autoPublish', false, 'smallChangeId', v_row.id, 'websiteBaseSha', v_row.base_sha));
	update public.qorpera_small_changes set state = 'landing' where id = v_row.id;
	return jsonb_build_object('state', 'ready');
end $$;

create function public.qorpera_small_change_look_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_small_change_waits(small.id, 'no_answer') from public.qorpera_small_changes as small
	where small.escalation_id = new.source_id and small.state = 'looking';
	return null;
end $$;
create trigger qorpera_small_change_look_ended after update of status on public.qorpera_wake_occurrences
	for each row when (new.source_kind = 'surface-escalation' and new.payload ->> 'reason' = 'verification_requested'
		and old.status <> new.status and new.status in ('completed', 'failed', 'cancelled', 'requires_review'))
	execute function public.qorpera_small_change_look_ended();

create function public.qorpera_small_change_job_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_row public.qorpera_small_changes%rowtype; v_main text;
begin
	if new.kind = 'publish_surface' then
		if new.status = 'completed' then
			update public.qorpera_small_changes as small set state = 'published', published_at = clock_timestamp()
			where small.surface_id = new.surface_id and small.state = 'landed' and not exists (
				select 1 from public.qorpera_surface_changes as change
				where change.id = any(small.change_ids) and change.published_at is null);
			update public.qorpera_small_changes set state = 'undone' where surface_id = new.surface_id and state = 'reverted';
		end if;
		return null;
	end if;
	select * into v_row from public.qorpera_small_changes
	where id = coalesce(new.payload #>> '{smallChange,id}', new.payload ->> 'smallChangeId')::uuid for update;
	if new.payload ? 'smallChange' then
		if new.status = 'failed' and v_row.state = 'judging' then
			perform public.qorpera_small_change_waits(v_row.id, 'not_judged', new.error_detail); end if;
	elsif new.kind = 'land_change' and v_row.state = 'landing' then
		select min(change.landed_main_after) into v_main from public.qorpera_surface_changes as change
		where change.id = any(v_row.change_ids) having bool_and(change.status = 'merged' and change.landed_main_before = v_row.base_sha);
		if new.status = 'failed' or v_main is null then
			perform public.qorpera_small_change_waits(v_row.id, 'not_landed', new.error_detail);
			return null;
		end if;
		update public.qorpera_small_changes set state = 'landed', main_after = v_main, landed_at = clock_timestamp(), shown = null
		where id = v_row.id;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (v_row.profile_id, v_row.session_id, 'system',
			'Published without asking: only a few words on a live page changed. A member can undo it with one click.');
		update public.qorpera_surfaces set publish_status = 'publishing', last_publish_error = null, updated_at = clock_timestamp()
		where id = v_row.surface_id;
		if not exists (select 1 from public.qorpera_surface_jobs
			where surface_id = v_row.surface_id and kind = 'publish_surface' and status = 'queued') then
			insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload)
			select surface.profile_id, surface.id, 'publish_surface', jsonb_build_object('repositoryKey', surface.repository_key,
				'manifestSha256', v_row.manifest_sha256)
			from public.qorpera_surfaces as surface where surface.id = v_row.surface_id;
		end if;
	elsif new.kind = 'restore_history' and v_row.state = 'undoing' then
		if new.status = 'failed' then
			update public.qorpera_small_changes set state = 'published', undone_at = null, undone_by_user_id = null,
				detail = coalesce(new.error_detail, 'The site could not be put back.') where id = v_row.id;
			return null;
		end if;
		update public.qorpera_small_changes set state = 'reverted' where id = v_row.id;
		if (new.payload ->> 'onlyBefore')::boolean then
			update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('pinnedHeadSha', v_row.base_sha)
			where surface_id = v_row.surface_id and kind = 'publish_surface' and status = 'queued' and created_at >= now();
		end if;
	end if;
	return null;
end $$;
create trigger qorpera_small_change_job_ended after update of status on public.qorpera_surface_jobs
	for each row when (old.status is distinct from new.status and new.status in ('completed', 'failed')
		and (new.kind = 'publish_surface' or new.payload ? 'smallChange' or new.payload ? 'smallChangeId'))
	execute function public.qorpera_small_change_job_ended();

create function public.qorpera_small_change_undo_problem(p_row public.qorpera_small_changes, p_surface public.qorpera_surfaces)
returns text language sql stable security definer set search_path = '' as $$
	select case
		when p_row.state <> 'published' then 'This change is not live'
		when p_surface.status <> 'active' or p_surface.publish_target <> 'qorpera_edge' then 'This site is published somewhere else now'
		when exists (select 1 from public.qorpera_surface_jobs as job where job.surface_id = p_surface.id
			and job.kind in ('land_change', 'undo_change', 'restore_history', 'publish_surface') and job.status in ('queued', 'running')
			and not job.payload ? 'smallChange') then 'Wait for the current update to finish'
		when p_surface.unpublished_change_count > 0 and p_surface.published_head_sha is distinct from p_row.main_after
			then 'Publish or undo the approved changes that are not live yet first'
	end
$$;

create function public.qorpera_small_change_json(p_session_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('id', small.id, 'state', case small.state when 'landed' then 'publishing'
			when 'reverted' then 'undoing' else small.state end,
		'publishedAt', small.published_at, 'undoneAt', small.undone_at,
		'canUndo', public.qorpera_small_change_undo_problem(small, surface) is null, 'problem', small.detail)
	from public.qorpera_small_changes as small join public.qorpera_surfaces as surface on surface.id = small.surface_id
	where small.session_id = p_session_id and small.landed_at is not null
	order by small.created_at desc limit 1
$$;

create function public.qorpera_undo_small_change(p_small_change_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_row public.qorpera_small_changes%rowtype; v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype; v_user uuid; v_problem text; v_now timestamptz := clock_timestamp();
begin
	select * into v_row from public.qorpera_small_changes where id = p_small_change_id;
	if v_row.id is null then raise exception 'Change not found' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_row.profile_id, true);
	select * into v_session from public.qorpera_surface_sessions where id = v_row.session_id for update;
	select * into v_surface from public.qorpera_surfaces where id = v_row.surface_id for update;
	select * into v_row from public.qorpera_small_changes where id = p_small_change_id for update;
	if v_row.state not in ('undoing', 'reverted', 'undone') then
		v_problem := public.qorpera_small_change_undo_problem(v_row, v_surface);
		if v_problem is not null then raise exception '%', v_problem using errcode = '55000'; end if;
		insert into public.qorpera_surface_jobs(profile_id, surface_id, kind, payload, requested_by_user_id)
		values (v_row.profile_id, v_row.surface_id, 'restore_history', jsonb_build_object('direction', 'back',
			'fromSha', v_row.main_after, 'targetSha', v_row.base_sha, 'title', left('Undo ' || v_session.title, 180),
			'smallChangeId', v_row.id, 'onlyBefore', v_surface.unpublished_change_count > 0), v_user);
		update public.qorpera_small_changes set state = 'undoing', undone_by_user_id = v_user, undone_at = v_now, detail = null
		where id = v_row.id;
		perform public.qorpera_small_change_waits(other.id, 'held') from public.qorpera_small_changes as other
		where other.surface_id = v_row.surface_id and other.state in ('judging', 'looking');
		update public.qorpera_surfaces set small_changes_held_at = v_now, updated_at = v_now where id = v_row.surface_id;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (v_row.profile_id, v_row.session_id, 'system',
			'A member undid this change. The site waits for a member''s yes again until a member says otherwise.');
	end if;
	return public.qorpera_surface_session_json(v_session);
end $$;

create function public.qorpera_set_small_changes(p_surface_id uuid, p_on boolean)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_surface public.qorpera_surfaces%rowtype; v_company public.qorpera_small_change_companies%rowtype; v_user uuid;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id for update;
	if v_surface.id is null then raise exception 'Surface not found' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_surface.profile_id, true);
	select * into v_company from public.qorpera_small_change_companies where profile_id = v_surface.profile_id for update;
	if v_company.profile_id is null or p_on is null then
		raise exception 'Small changes are not set up for this company' using errcode = '55000'; end if;
	if v_company.off_at is not null and p_on and not exists (select 1 from public.qorpera_profile_members
		where profile_id = v_surface.profile_id and user_id = v_user and role = 'owner') then
		raise exception 'Only an owner can turn this on again' using errcode = '42501'; end if;
	update public.qorpera_small_change_companies
	set off_at = case when p_on then null else coalesce(off_at, clock_timestamp()) end where profile_id = v_surface.profile_id;
	update public.qorpera_surfaces set updated_at = clock_timestamp(),
		small_changes_held_at = case when p_on then null else small_changes_held_at end
	where id = p_surface_id returning * into v_surface;
	return public.qorpera_surface_summary_json(v_surface);
end $$;

create temp table small_change_before as
select procedure.oid, to_jsonb(procedure) - 'prosrc' as fields from pg_proc as procedure where procedure.oid = any(array[
	'public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)'::regprocedure,
	'public.qorpera_native_surface_review_turn(jsonb,uuid,text,text)'::regprocedure,
	'public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
	'public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	'public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure]);

create function pg_temp.small_change_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer := (length(v_def) - length(replace(v_def, p_old, ''))) / length(p_old);
begin
	if v_found <> 1 then
		raise exception '20261001008000 anchor found % time(s) in %: %', v_found, p_target, left(p_old, 120); end if;
	execute replace(v_def, p_old, p_new);
end $$;

select pg_temp.small_change_patch('public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)'::regprocedure,
$old$	if v_session.notify_on_ready then$old$,
$new$	perform public.qorpera_consider_small_change(v_session.id);
	if v_session.notify_on_ready then$new$);

select pg_temp.small_change_patch('public.qorpera_native_surface_review_turn(jsonb,uuid,text,text)'::regprocedure,
$old$	v_summary text;$old$,
$new$	v_summary text;
	v_small jsonb;$new$);
select pg_temp.small_change_patch('public.qorpera_native_surface_review_turn(jsonb,uuid,text,text)'::regprocedure,
$old$	v_run := public.qorpera_native_tool_locked_run(p_binding);$old$,
$new$	v_run := public.qorpera_native_tool_locked_run(p_binding);
	v_small := public.qorpera_small_change_look(v_run, p_session_id, p_verdict, p_feedback);
	if v_small is not null then return v_small; end if;$new$);

select pg_temp.small_change_patch('public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
$old$		'verificationPending', v_session.verification_request_id is not null,$old$,
$new$		'verificationPending', v_session.verification_request_id is not null,
		'smallChange', (select small.shown from public.qorpera_small_changes as small
			where small.session_id = v_session.id and small.state = 'looking'),$new$);

select pg_temp.small_change_patch('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
$old$		'missionId', p_session.mission_id,$old$,
$new$		'missionId', p_session.mission_id,
		'smallChange', public.qorpera_small_change_json(p_session.id),$new$);

select pg_temp.small_change_patch('public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure,
$old$		'autoPublish', p_surface.auto_publish,$old$,
$new$		'autoPublish', p_surface.auto_publish,
		'smallChanges', (select jsonb_build_object('on', company.off_at is null and p_surface.small_changes_held_at is null,
				'held', p_surface.small_changes_held_at is not null)
			from public.qorpera_small_change_companies as company
			where company.profile_id = p_surface.profile_id and p_surface.surface_kind = 'website'
				and p_surface.publish_target = 'qorpera_edge'),$new$);

do $$ declare v_bad text; v_name regprocedure; begin
	select string_agg(procedure.oid::regprocedure::text, ', ') into v_bad from pg_proc as procedure
	join small_change_before as before on before.oid = procedure.oid where before.fields is distinct from to_jsonb(procedure) - 'prosrc';
	if v_bad is not null then raise exception '20261001008000: function metadata changed for %', v_bad; end if;
	for v_name in select procedure.oid::regprocedure from pg_proc as procedure
		where procedure.pronamespace = 'public'::regnamespace and (procedure.proname like 'qorpera\_small\_change\_%'
			or procedure.proname in ('qorpera_consider_small_change', 'qorpera_surface_small_change_judged',
				'qorpera_undo_small_change', 'qorpera_set_small_changes')) loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
	end loop;
end $$;
grant execute on function public.qorpera_surface_small_change_judged(uuid, uuid, jsonb) to service_role;
grant execute on function public.qorpera_undo_small_change(uuid), public.qorpera_set_small_changes(uuid, boolean) to authenticated;

drop function pg_temp.small_change_patch(regprocedure, text, text);
drop table small_change_before;
