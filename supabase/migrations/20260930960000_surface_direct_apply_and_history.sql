set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_surface_revisions') is not null then
		raise exception '20260930960000_surface_direct_apply_and_history is already applied';
	end if;
	if to_regclass('public.qorpera_surfaces') is null
		or to_regclass('public.qorpera_surface_folder_snapshots') is null
		or to_regclass('public.qorpera_surface_jobs') is null
		or to_regprocedure('public.qorpera_surface_save_folder_snapshot(uuid,uuid,text,text,uuid[],jsonb,jsonb,jsonb)') is null
		or to_regprocedure('public.qorpera_surface_load_folder_snapshot(uuid,uuid,uuid,text)') is null
		or to_regprocedure('public.qorpera_surface_summary_json(public.qorpera_surfaces)') is null
		or to_regprocedure('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)') is null
		or to_regprocedure('public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)') is null
		or to_regprocedure('public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)') is null
		or to_regprocedure('public.qorpera_surface_fail_reconciliation(uuid,text,uuid)') is null
		or to_regprocedure('public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)') is null then
		raise exception '20260930960000 requires prior surface platform, reconciliation, and app-secret migrations';
	end if;
end $$;

alter table public.qorpera_surface_folder_snapshots
	add column if not exists files_after jsonb
		check (files_after is null or jsonb_typeof(files_after) = 'object');

alter table public.qorpera_surfaces
	add column if not exists history_cursor_seq integer not null default 0
		check (history_cursor_seq >= 0);

create table public.qorpera_surface_revisions (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	seq integer not null check (seq >= 1),
	title text not null check (char_length(btrim(title)) between 1 and 200),
	source_kind text not null check (source_kind in ('folder', 'code_repo')),
	session_id uuid references public.qorpera_surface_sessions(id) on delete set null,
	change_ids uuid[] not null default '{}'::uuid[],
	main_before text,
	main_after text,
	folder_snapshot_id text,
	superseded_at timestamptz,
	created_at timestamptz not null default clock_timestamp()
);

create unique index qorpera_surface_revisions_active_seq_idx
	on public.qorpera_surface_revisions(surface_id, seq)
	where superseded_at is null;

create index qorpera_surface_revisions_surface_idx
	on public.qorpera_surface_revisions(surface_id, created_at desc);

alter table public.qorpera_surface_revisions enable row level security;
revoke all on public.qorpera_surface_revisions
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$ begin
	if to_regprocedure('public.qorpera_live_hint_internal()') is not null then
		create constraint trigger qorpera_live_hint
			after insert or update or delete on public.qorpera_surface_revisions
			deferrable initially deferred for each row
			execute function public.qorpera_live_hint_internal('surfaces');
	end if;
end $$;

do $$
declare
	v_kinds text[];
begin
	select array_agg(m.value[1] order by m.ordinality) into v_kinds
	from pg_constraint as c
	cross join lateral regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g')
		with ordinality as m(value, ordinality)
	where c.conrelid = 'public.qorpera_surface_jobs'::regclass
		and c.conname = 'qorpera_surface_jobs_kind_check';
	if v_kinds is null or not ('land_change' = any(v_kinds)) then
		raise exception '20260930960000: unexpected qorpera_surface_jobs_kind_check kinds: %', v_kinds;
	end if;
	if not ('restore_history' = any(v_kinds)) then
		v_kinds := v_kinds || array['restore_history'];
	end if;
	execute format('alter table public.qorpera_surface_jobs
		drop constraint qorpera_surface_jobs_kind_check,
		add constraint qorpera_surface_jobs_kind_check check (kind in (%s))',
		(select string_agg(quote_literal(k), ', ' order by o)
			from unnest(v_kinds) with ordinality as u(k, o)));
end $$;

create function public.qorpera_surface_is_direct_apply(
	p_archetype text,
	p_source_kind text,
	p_surface_kind text,
	p_slug text default '',
	p_icon text default ''
)
returns boolean
language sql immutable set search_path = '' as $$
	select (p_archetype = 'studio' and p_source_kind = 'folder')
		or (
			p_archetype = 'live_build'
			and p_source_kind = 'code_repo'
			and (
				case
					when p_surface_kind is not null and p_surface_kind not in ('custom', 'members') then p_surface_kind
					when p_icon = 'phone' or coalesce(p_slug, '') ~ '(mobile|ios|android)' then 'mobile_app'
					when p_icon = 'window' or coalesce(p_slug, '') ~ 'desktop' then 'desktop_app'
					when p_icon = 'chart' or coalesce(p_slug, '') ~ '(dashboard|finance|kpi|metrics)' then 'dashboard'
					when p_icon = 'spark' or coalesce(p_slug, '') ~ '(^|-)(app|portal)(-|$)' then 'web_app'
					when coalesce(p_icon, '') in ('', 'globe', 'page') then 'website'
					else 'custom'
				end
			) in ('dashboard', 'custom')
		)
$$;
revoke all on function public.qorpera_surface_is_direct_apply(text, text, text, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_surface_history_json(p_surface public.qorpera_surfaces)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_cur public.qorpera_surface_revisions%rowtype;
	v_next public.qorpera_surface_revisions%rowtype;
	v_last_job public.qorpera_surface_jobs%rowtype;
	v_total integer := 0;
	v_busy boolean := false;
	v_can_back boolean := false;
	v_can_forward boolean := false;
	v_last_error text := null;
	v_last_error_dir text := null;
begin
	if not public.qorpera_surface_is_direct_apply(
		p_surface.archetype, p_surface.source_kind, p_surface.surface_kind, p_surface.slug, p_surface.icon
	) then
		return null;
	end if;

	select count(*)::integer into v_total
	from public.qorpera_surface_revisions r
	where r.surface_id = p_surface.id
		and r.superseded_at is null;

	if p_surface.history_cursor_seq > 0 then
		select * into v_cur
		from public.qorpera_surface_revisions r
		where r.surface_id = p_surface.id
			and r.superseded_at is null
			and r.seq = p_surface.history_cursor_seq
		limit 1;
	end if;

	select * into v_next
	from public.qorpera_surface_revisions r
	where r.surface_id = p_surface.id
		and r.superseded_at is null
		and r.seq = p_surface.history_cursor_seq + 1
	limit 1;

	select exists (
		select 1
		from public.qorpera_surface_jobs j
		where j.surface_id = p_surface.id
			and j.kind in ('land_change', 'undo_change', 'restore_history')
			and j.status in ('queued', 'running')
	) into v_busy;

	if not v_busy then
		select j.* into v_last_job
		from public.qorpera_surface_jobs j
		where j.surface_id = p_surface.id
			and j.kind in ('land_change', 'undo_change', 'restore_history')
			and j.status in ('completed', 'failed')
		order by coalesce(j.completed_at, j.updated_at, j.created_at) desc, j.id desc
		limit 1;

		if v_last_job.id is not null and v_last_job.kind = 'restore_history' and v_last_job.status = 'failed' then
			v_last_error := coalesce(
				nullif(btrim(coalesce(v_last_job.error_detail, '')), ''),
				'Could not step version history.'
			);
			if (v_last_job.payload ->> 'direction') in ('back', 'forward') then
				v_last_error_dir := v_last_job.payload ->> 'direction';
			end if;
		end if;
	end if;

	v_can_back := p_surface.history_cursor_seq > 0
		and v_cur.id is not null
		and (
			(p_surface.source_kind = 'folder' and nullif(btrim(coalesce(v_cur.folder_snapshot_id, '')), '') is not null)
			or (
				p_surface.source_kind = 'code_repo'
				and coalesce(v_cur.main_before, '') ~ '^[0-9a-f]{40}$'
				and coalesce(v_cur.main_after, '') ~ '^[0-9a-f]{40}$'
			)
		);

	v_can_forward := v_next.id is not null
		and (
			(p_surface.source_kind = 'folder' and nullif(btrim(coalesce(v_next.folder_snapshot_id, '')), '') is not null)
			or (
				p_surface.source_kind = 'code_repo'
				and coalesce(v_next.main_before, '') ~ '^[0-9a-f]{40}$'
				and coalesce(v_next.main_after, '') ~ '^[0-9a-f]{40}$'
			)
		);

	return jsonb_build_object(
		'cursorSeq', p_surface.history_cursor_seq,
		'totalCount', v_total,
		'canBack', v_can_back,
		'canForward', v_can_forward,
		'backTitle', case when v_can_back then v_cur.title else null end,
		'forwardTitle', case when v_can_forward then v_next.title else null end,
		'busy', v_busy,
		'lastError', v_last_error,
		'lastErrorDirection', v_last_error_dir
	);
end $$;
revoke all on function public.qorpera_surface_history_json(public.qorpera_surfaces)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

drop function public.qorpera_surface_save_folder_snapshot(uuid, uuid, text, text, uuid[], jsonb, jsonb, jsonb);

create function public.qorpera_surface_save_folder_snapshot(
	p_profile_id uuid,
	p_surface_id uuid,
	p_snapshot_id text,
	p_folder_root text,
	p_change_ids uuid[],
	p_files_before jsonb,
	p_versions_after jsonb default null,
	p_after_content_sha256 jsonb default null,
	p_files_after jsonb default null
)
returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
	if p_profile_id is null or p_surface_id is null or nullif(btrim(coalesce(p_snapshot_id, '')), '') is null
		or p_files_before is null or jsonb_typeof(p_files_before) <> 'object'
		or (p_files_after is not null and jsonb_typeof(p_files_after) <> 'object') then
		raise exception 'Invalid folder snapshot payload' using errcode = '22023';
	end if;
	if not exists (
		select 1 from public.qorpera_surfaces s
		where s.id = p_surface_id and s.profile_id = p_profile_id
	) then
		raise exception 'Surface not found for profile' using errcode = 'P0002';
	end if;
	insert into public.qorpera_surface_folder_snapshots(
		profile_id, surface_id, snapshot_id, folder_root, change_ids,
		files_before, files_after, versions_after, after_content_sha256
	)
	values (
		p_profile_id, p_surface_id, btrim(p_snapshot_id), coalesce(p_folder_root, ''),
		coalesce(p_change_ids, '{}'), p_files_before, p_files_after, p_versions_after, p_after_content_sha256
	)
	on conflict (profile_id, surface_id, snapshot_id) do update
	set
		change_ids = excluded.change_ids,
		files_before = excluded.files_before,
		files_after = coalesce(excluded.files_after, public.qorpera_surface_folder_snapshots.files_after),
		versions_after = coalesce(excluded.versions_after, public.qorpera_surface_folder_snapshots.versions_after),
		after_content_sha256 = coalesce(excluded.after_content_sha256, public.qorpera_surface_folder_snapshots.after_content_sha256);

	return jsonb_build_object('saved', true, 'snapshotId', btrim(p_snapshot_id));
end $$;
revoke all on function public.qorpera_surface_save_folder_snapshot(uuid, uuid, text, text, uuid[], jsonb, jsonb, jsonb, jsonb)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_surface_save_folder_snapshot(uuid, uuid, text, text, uuid[], jsonb, jsonb, jsonb, jsonb)
	to service_role;

create temp table sdah_before as
select p.oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc as p
where p.pronamespace = 'public'::regnamespace
	and p.oid = any(array[
		'public.qorpera_surface_load_folder_snapshot(uuid,uuid,uuid,text)'::regprocedure,
		'public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure,
		'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
		'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
		'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
		'public.qorpera_surface_fail_reconciliation(uuid,text,uuid)'::regprocedure,
		'public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)'::regprocedure
	]);

create function pg_temp.sdah_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	if coalesce(cardinality(p_pairs), 0) = 0 or cardinality(p_pairs) % 2 <> 0 then
		raise exception '20260930960000 invalid patch pairs for %', p_target::text;
	end if;
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930960000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.sdah_patch(
	'public.qorpera_surface_load_folder_snapshot(uuid,uuid,uuid,text)'::regprocedure,
	array[
$old$		'filesBefore', v_row.files_before,
		'versionsAfter', v_row.versions_after,$old$,
$new$		'filesBefore', v_row.files_before,
		'filesAfter', v_row.files_after,
		'versionsAfter', v_row.versions_after,$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_surface_summary_json(public.qorpera_surfaces)'::regprocedure,
	array[
$old$		'sortOrder', p_surface.sort_order$old$,
$new$		'directApply', public.qorpera_surface_is_direct_apply(p_surface.archetype, p_surface.source_kind, p_surface.surface_kind, p_surface.slug, p_surface.icon),
		'history', public.qorpera_surface_history_json(p_surface),
		'sortOrder', p_surface.sort_order$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
	array[
$old$	v_rec_id uuid;
	v_rec_ready boolean := false;
	v_rec_owned boolean := false;$old$,
$new$	v_rec_id uuid;
	v_rec_ready boolean := false;
	v_rec_owned boolean := false;
	v_surface public.qorpera_surfaces%rowtype;
	v_da_change_ids uuid[] := '{}'::uuid[];
	v_da_needs_worker boolean := false;
	v_da_last_sha text;
	v_da_merged_count integer := 0;
	v_da_rev_title text;
	v_da_next_seq integer;
	v_da_now timestamptz;$new$,
$old$	returning * into v_session;

	if v_next_state in ('needs_input', 'failed') and not coalesce(v_session.is_internal, false) then$old$,
$new$	returning * into v_session;

	if v_next_state = 'ready' and not coalesce(v_session.is_internal, false) and p_question is null then
		select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id for update;
		if v_surface.id is not null
			and v_surface.status = 'active'
			and public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon) then
			v_da_now := clock_timestamp();
			perform 1
			from public.qorpera_surface_changes ch
			where ch.session_id = p_session_id
			order by ch.seq asc, ch.id asc
			for update;

			with ranked_options as (
				select
					ch.id,
					row_number() over (
						partition by ch.option_group_key
						order by ch.seq desc, ch.id desc
					) as opt_rank
				from public.qorpera_surface_changes ch
				where ch.session_id = p_session_id
					and ch.status in ('staged', 'conflicted')
					and ch.option_group_key is not null
			)
			update public.qorpera_surface_changes ch
			set status = 'discarded', conflict_paths = null, resolved_at = v_da_now
			from ranked_options ro
			where ch.id = ro.id and ro.opt_rank > 1;

			select
				coalesce(array_agg(ch.id order by ch.seq asc, ch.id asc), '{}'::uuid[]),
				bool_or(
					(ch.kind = 'git_range' and v_surface.repository_key is not null and ch.head_sha is not null)
					or (ch.kind in ('folder_patch', 'ops_action') and ch.patch_manifest is not null)
				)
			into v_da_change_ids, v_da_needs_worker
			from public.qorpera_surface_changes ch
			where ch.session_id = p_session_id
				and ch.status in ('staged', 'conflicted');

			if cardinality(v_da_change_ids) > 0
				and not exists (
					select 1 from public.qorpera_surface_jobs j
					where j.surface_id = v_session.surface_id
						and j.kind in ('land_change', 'undo_change')
						and j.status in ('queued', 'running')
						and (
							(j.payload ? 'changeId' and (j.payload ->> 'changeId')::uuid = any(v_da_change_ids))
							or exists (
								select 1
								from jsonb_array_elements_text(coalesce(j.payload -> 'changeIds', '[]'::jsonb)) as x
								where x::uuid = any(v_da_change_ids)
							)
						)
				) then
				if coalesce(v_da_needs_worker, false) then
					update public.qorpera_surface_changes
					set
						status = 'merging',
						conflict_paths = null,
						approved_by_user_id = coalesce(v_session.turn_requested_by_user_id, v_session.created_by_user_id)
					where id = any(v_da_change_ids);

					insert into public.qorpera_surface_jobs(
						profile_id, surface_id, session_id, kind, payload, requested_by_user_id
					)
					values (
						v_session.profile_id,
						v_session.surface_id,
						p_session_id,
						'land_change',
						jsonb_build_object(
							'changeIds', to_jsonb(v_da_change_ids),
							'autoPublish', (v_surface.source_kind = 'code_repo'),
							'directApply', true
						),
						coalesce(v_session.turn_requested_by_user_id, v_session.created_by_user_id)
					);
				else
					select ch.head_sha, ch.title
					into v_da_last_sha, v_da_rev_title
					from public.qorpera_surface_changes ch
					where ch.id = any(v_da_change_ids)
					order by ch.seq desc, ch.id desc
					limit 1;

					update public.qorpera_surface_changes
					set
						status = 'merged',
						conflict_paths = null,
						approved_by_user_id = coalesce(v_session.turn_requested_by_user_id, v_session.created_by_user_id),
						published_at = v_da_now,
						published_by_user_id = coalesce(v_session.turn_requested_by_user_id, v_session.created_by_user_id),
						resolved_at = v_da_now
					where id = any(v_da_change_ids);
					get diagnostics v_da_merged_count = row_count;

					v_da_next_seq := null;
					if v_da_merged_count > 0
						and v_surface.source_kind = 'code_repo'
						and coalesce(v_da_last_sha, '') ~ '^[0-9a-f]{40}$'
						and v_da_last_sha is distinct from v_surface.live_head_sha then
						update public.qorpera_surface_revisions
						set superseded_at = v_da_now
						where surface_id = v_session.surface_id
							and superseded_at is null
							and seq > v_surface.history_cursor_seq;
						v_da_next_seq := v_surface.history_cursor_seq + 1;
						insert into public.qorpera_surface_revisions(
							profile_id, surface_id, seq, title, source_kind, session_id,
							change_ids, main_before, main_after
						)
						values (
							v_session.profile_id, v_session.surface_id, v_da_next_seq,
							left(coalesce(nullif(btrim(v_da_rev_title), ''), nullif(btrim(v_session.title), ''), 'Update'), 200),
							v_surface.source_kind, p_session_id,
							v_da_change_ids, v_surface.live_head_sha, v_da_last_sha
						);
					end if;

					update public.qorpera_surfaces
					set
						live_head_sha = coalesce(v_da_last_sha, live_head_sha),
						published_head_sha = coalesce(v_da_last_sha, published_head_sha),
						folder_revision = case when source_kind = 'folder' then folder_revision + 1 else folder_revision end,
						history_cursor_seq = coalesce(v_da_next_seq, history_cursor_seq),
						unpublished_change_count = 0,
						updated_at = v_da_now
					where id = v_session.surface_id;

					update public.qorpera_surface_sessions
					set has_active_chat = false, updated_at = v_da_now
					where id = p_session_id;

					v_session := public.qorpera_evaluate_surface_session_lifecycle(p_session_id);
				end if;
			end if;
		end if;
	end if;

	if v_next_state in ('needs_input', 'failed') and not coalesce(v_session.is_internal, false) then$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
	array[
$old$	v_repo public.qorpera_code_repositories%rowtype;
	v_queued_publish_id uuid;
	v_eval_sid uuid;
begin$old$,
$new$	v_repo public.qorpera_code_repositories%rowtype;
	v_queued_publish_id uuid;
	v_eval_sid uuid;
	v_direct_apply boolean := false;
	v_direct_apply_job boolean := false;
	v_rev_snapshot_id text;
	v_rev_main_before text;
	v_rev_main_after text;
	v_rev_title text;
	v_next_seq integer;
	v_to_seq integer;
begin$new$,
$old$	if v_job.kind not in ('land_change', 'undo_change') then
		raise exception 'Surface job is not a merge job' using errcode = '22023';
	end if;$old$,
$new$	if v_job.kind not in ('land_change', 'undo_change', 'restore_history') then
		raise exception 'Surface job is not a merge job' using errcode = '22023';
	end if;$new$,
$old$	select * into v_surface from public.qorpera_surfaces where id = v_job.surface_id for update;$old$,
$new$	select * into v_surface from public.qorpera_surfaces where id = v_job.surface_id for update;
	v_direct_apply := public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon);
	v_direct_apply_job := v_direct_apply and coalesce((v_job.payload ->> 'directApply')::boolean, false);$new$,
$old$			update public.qorpera_surface_changes
			set
				status = 'merged',
				conflict_paths = null,
				landed_main_before = coalesce(p_main_before, landed_main_before),
				landed_main_after = coalesce(p_main_after, landed_main_after),
				pre_merge_snapshot = coalesce(p_pre_merge_snapshot, pre_merge_snapshot),
				resolved_at = clock_timestamp()
			where id = any(v_change_ids)
				and surface_id = v_job.surface_id
				and status in ('merging', 'staged', 'conflicted');
			get diagnostics v_merged_count = row_count;$old$,
$new$			update public.qorpera_surface_changes
			set
				status = 'merged',
				conflict_paths = null,
				landed_main_before = coalesce(p_main_before, landed_main_before),
				landed_main_after = coalesce(p_main_after, landed_main_after),
				pre_merge_snapshot = coalesce(p_pre_merge_snapshot, pre_merge_snapshot),
				published_at = case
					when v_direct_apply_job and v_surface.source_kind = 'folder' then coalesce(published_at, clock_timestamp())
					else published_at
				end,
				published_by_user_id = case
					when v_direct_apply_job and v_surface.source_kind = 'folder' then coalesce(published_by_user_id, v_job.requested_by_user_id)
					else published_by_user_id
				end,
				resolved_at = clock_timestamp()
			where id = any(v_change_ids)
				and surface_id = v_job.surface_id
				and status in ('merging', 'staged', 'conflicted');
			get diagnostics v_merged_count = row_count;

			v_next_seq := null;
			if v_direct_apply and v_merged_count > 0 then
				v_rev_snapshot_id := case
					when v_surface.source_kind = 'folder' then
						nullif(btrim(coalesce(
							p_pre_merge_snapshot ->> 'snapshotId',
							p_pre_merge_snapshot ->> 'externalSnapshotId',
							''
						)), '')
					else null
				end;
				v_rev_main_before := case
					when v_surface.source_kind = 'code_repo' then
						nullif(btrim(coalesce(p_main_before, v_surface.live_head_sha, '')), '')
					else null
				end;
				v_rev_main_after := case
					when v_surface.source_kind = 'code_repo' then
						nullif(btrim(coalesce(p_main_after, '')), '')
					else null
				end;

				if (v_surface.source_kind = 'folder' and v_rev_snapshot_id is not null)
					or (v_surface.source_kind = 'code_repo'
						and coalesce(v_rev_main_after, '') ~ '^[0-9a-f]{40}$'
						and v_rev_main_after is distinct from v_rev_main_before) then
					update public.qorpera_surface_revisions
					set superseded_at = clock_timestamp()
					where surface_id = v_job.surface_id
						and superseded_at is null
						and seq > v_surface.history_cursor_seq;

					v_next_seq := v_surface.history_cursor_seq + 1;
					select coalesce(
						(select nullif(btrim(ch.title), '')
							from public.qorpera_surface_changes ch
							where ch.id = any(v_change_ids)
							order by ch.seq desc, ch.id desc
							limit 1),
						(select nullif(btrim(s.title), '')
							from public.qorpera_surface_sessions s
							where s.id = v_job.session_id),
						'Update'
					) into v_rev_title;

					insert into public.qorpera_surface_revisions(
						profile_id, surface_id, seq, title, source_kind, session_id,
						change_ids, main_before, main_after, folder_snapshot_id
					)
					values (
						v_job.profile_id, v_job.surface_id, v_next_seq,
						left(coalesce(nullif(btrim(v_rev_title), ''), 'Update'), 200),
						v_surface.source_kind, v_job.session_id,
						v_change_ids, v_rev_main_before, v_rev_main_after, v_rev_snapshot_id
					);
				end if;
			end if;$new$,
$old$			update public.qorpera_surfaces
			set
				live_head_sha = coalesce(p_main_after, live_head_sha),
				folder_revision = case when source_kind = 'folder' then folder_revision + 1 else folder_revision end,
				unpublished_change_count = unpublished_change_count + greatest(v_merged_count, 0),
				updated_at = clock_timestamp()
			where id = v_job.surface_id;$old$,
$new$			update public.qorpera_surfaces
			set
				live_head_sha = coalesce(p_main_after, live_head_sha),
				folder_revision = case when source_kind = 'folder' then folder_revision + 1 else folder_revision end,
				history_cursor_seq = coalesce(v_next_seq, history_cursor_seq),
				unpublished_change_count = case
					when v_direct_apply_job and source_kind = 'folder' then 0
					else unpublished_change_count + greatest(v_merged_count, 0)
				end,
				updated_at = clock_timestamp()
			where id = v_job.surface_id;$new$,
$old$			if coalesce((v_job.payload ->> 'autoPublish')::boolean, false) then$old$,
$new$			if (coalesce((v_job.payload ->> 'autoPublish')::boolean, false)
					or (v_direct_apply_job and v_surface.source_kind = 'code_repo'))
				and not (v_direct_apply_job and v_surface.source_kind = 'folder') then$new$,
$old$				if v_rec.id is not null and v_rec.status = 'ready' and v_rec.updated_at > v_job.created_at then$old$,
$new$				if v_rec.id is not null and v_rec.status in ('queued', 'running')
					and v_direct_apply_job and v_surface.source_kind = 'code_repo' then
					update public.qorpera_surface_reconciliations
					set auto_publish_after = true, updated_at = clock_timestamp()
					where id = v_rec.id;
				end if;
				if v_rec.id is not null and v_rec.status = 'ready' and v_rec.updated_at > v_job.created_at then$new$,
$old$			if ((v_job.payload ? 'reconciliationId')
				or v_rec.id is null
				or v_rec.status = 'failed'
				or (v_rec.status = 'ready' and v_rec.updated_at <= v_job.created_at))
				and coalesce(
					v_job.session_id,
					(select ch.session_id from public.qorpera_surface_changes ch where ch.id = p_conflict_change_id and ch.surface_id = v_job.surface_id)
				) is not null then$old$,
$new$			if ((v_job.payload ? 'reconciliationId')
				or v_rec.id is null
				or v_rec.status = 'failed'
				or (v_rec.status = 'ready' and v_rec.updated_at <= v_job.created_at)) then
				if v_direct_apply_job then
					update public.qorpera_surface_sessions
					set state = 'failed', updated_at = clock_timestamp()
					where id in (
						select v_job.session_id where v_job.session_id is not null
						union
						select x::uuid
						from jsonb_array_elements_text(
							case when jsonb_typeof(v_job.payload -> 'combinedSessionIds') = 'array' then v_job.payload -> 'combinedSessionIds' else '[]'::jsonb end
						) as x
						union
						select ch.session_id from public.qorpera_surface_changes ch where ch.id = any(v_change_ids)
					)
						and not is_internal
						and state = 'ready';
				end if;
			end if;

			if ((v_job.payload ? 'reconciliationId')
				or v_rec.id is null
				or v_rec.status = 'failed'
				or (v_rec.status = 'ready' and v_rec.updated_at <= v_job.created_at))
				and coalesce(
					v_job.session_id,
					(select ch.session_id from public.qorpera_surface_changes ch where ch.id = p_conflict_change_id and ch.surface_id = v_job.surface_id)
				) is not null then$new$,
$old$			from (
				select v_job.session_id as sid where v_job.session_id is not null
				union
				select ch.session_id as sid from public.qorpera_surface_changes ch where ch.id = any(v_change_ids)
			) affected;
		end if;

		for v_eval_sid in$old$,
$new$			from (
				select v_job.session_id as sid where v_job.session_id is not null
				union
				select ch.session_id as sid from public.qorpera_surface_changes ch where ch.id = any(v_change_ids)
			) affected;

			if v_direct_apply_job then
				update public.qorpera_surface_sessions
				set state = 'failed', updated_at = clock_timestamp()
				where id in (
					select v_job.session_id where v_job.session_id is not null
					union
					select x::uuid
					from jsonb_array_elements_text(
						case when jsonb_typeof(v_job.payload -> 'combinedSessionIds') = 'array' then v_job.payload -> 'combinedSessionIds' else '[]'::jsonb end
					) as x
					union
					select ch.session_id from public.qorpera_surface_changes ch where ch.id = any(v_change_ids)
				)
					and not is_internal
					and state = 'ready';
			end if;
		end if;

		if v_direct_apply_job and p_status = 'landed' then
			update public.qorpera_surface_sessions
			set has_active_chat = false, updated_at = clock_timestamp()
			where id in (
				select v_job.session_id where v_job.session_id is not null
				union
				select x::uuid
				from jsonb_array_elements_text(
					case when jsonb_typeof(v_job.payload -> 'combinedSessionIds') = 'array' then v_job.payload -> 'combinedSessionIds' else '[]'::jsonb end
				) as x
				union
				select ch.session_id from public.qorpera_surface_changes ch where ch.id = any(v_change_ids)
			)
				and not is_internal;
		end if;

		for v_eval_sid in$new$,
$old$	end if;

	update public.qorpera_surface_jobs
	set
		status = case when p_status in ('landed', 'conflicted') then 'completed' else 'failed' end,$old$,
$new$	elsif v_job.kind = 'restore_history' then
		if p_status = 'landed' then
			v_to_seq := case
				when coalesce(v_job.payload ->> 'toSeq', '') ~ '^[0-9]+$' then (v_job.payload ->> 'toSeq')::integer
				else null
			end;

			update public.qorpera_surfaces
			set
				history_cursor_seq = coalesce(v_to_seq, history_cursor_seq),
				live_head_sha = coalesce(p_main_after, live_head_sha),
				folder_revision = case when source_kind = 'folder' then folder_revision + 1 else folder_revision end,
				publish_status = case when source_kind = 'code_repo' and repository_key is not null then 'publishing' else publish_status end,
				last_publish_error = case when source_kind = 'code_repo' and repository_key is not null then null else last_publish_error end,
				updated_at = clock_timestamp()
			where id = v_job.surface_id;

			if v_surface.source_kind = 'code_repo' and v_surface.repository_key is not null then
				if coalesce(p_main_after, '') ~ '^[0-9a-f]{40}$'
					and strpos(v_surface.repository_key, '/') > 1 then
					select r.* into v_repo
					from public.qorpera_code_repositories r
					join public.qorpera_company_cofounders cof on cof.profile_id = v_job.profile_id
					where r.environment_id = cof.environment_id
						and r.owner = split_part(v_surface.repository_key, '/', 1)
						and r.name = split_part(v_surface.repository_key, '/', 2)
					for update of r;

					if v_repo.environment_id is not null then
						update public.qorpera_code_repositories
						set main_sha = p_main_after
						where environment_id = v_repo.environment_id
							and owner = v_repo.owner
							and name = v_repo.name;

						if v_repo.last_main is not null and v_repo.last_main is distinct from p_main_after then
							perform public.qorpera_code_change_found(
								v_repo.environment_id, v_repo.owner, v_repo.name, v_repo.last_main, p_main_after
							);
						end if;
					end if;
				end if;

				select q.id into v_queued_publish_id
				from public.qorpera_surface_jobs q
				where q.surface_id = v_job.surface_id
					and q.kind = 'publish_surface'
					and q.status = 'queued'
				order by q.created_at asc, q.id asc
				limit 1
				for update skip locked;

				if v_queued_publish_id is not null then
					update public.qorpera_surface_jobs
					set
						payload = jsonb_build_object('repositoryKey', v_surface.repository_key),
						requested_by_user_id = v_job.requested_by_user_id,
						updated_at = clock_timestamp()
					where id = v_queued_publish_id;
				else
					insert into public.qorpera_surface_jobs(
						profile_id, surface_id, kind, payload, requested_by_user_id
					)
					values (
						v_job.profile_id, v_job.surface_id, 'publish_surface',
						jsonb_build_object('repositoryKey', v_surface.repository_key),
						v_job.requested_by_user_id
					);
				end if;
			end if;
		else
			update public.qorpera_surfaces
			set updated_at = clock_timestamp()
			where id = v_job.surface_id;
		end if;
	end if;

	update public.qorpera_surface_jobs
	set
		status = case
			when p_status = 'landed' or (p_status = 'conflicted' and v_job.kind <> 'restore_history') then 'completed'
			else 'failed'
		end,$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_surface_fail_reconciliation(uuid,text,uuid)'::regprocedure,
	array[
$old$	if coalesce(v_had_auto_approve, false) then
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		select distinct
			v_rec.profile_id,
			ch.session_id,
			'system',
			'Could not apply this change automatically. Try approving again.'
		from public.qorpera_surface_changes ch
		where ch.surface_id = v_rec.surface_id
			and ch.id = any(v_rec.selected_change_ids);
	end if;$old$,
$new$	if coalesce(v_had_auto_approve, false) then
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		select distinct
			v_rec.profile_id,
			ch.session_id,
			'system',
			'Could not apply this change automatically. Try approving again.'
		from public.qorpera_surface_changes ch
		where ch.surface_id = v_rec.surface_id
			and ch.id = any(v_rec.selected_change_ids);

		update public.qorpera_surface_sessions s
		set state = 'failed', updated_at = v_now
		where s.surface_id = v_rec.surface_id
			and not s.is_internal
			and s.state = 'ready'
			and exists (
				select 1 from public.qorpera_surfaces sf
				where sf.id = v_rec.surface_id
					and public.qorpera_surface_is_direct_apply(sf.archetype, sf.source_kind, sf.surface_kind, sf.slug, sf.icon)
			)
			and s.id in (
				select ch.session_id
				from public.qorpera_surface_changes ch
				where ch.surface_id = v_rec.surface_id
					and ch.id = any(v_rec.selected_change_ids)
			);
	end if;$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)'::regprocedure,
	array[
$old$					and j.kind in ('land_change', 'undo_change')
					and j.status in ('queued', 'running')
					and (
						(j.payload ? 'changeId' and (j.payload ->> 'changeId')::uuid = any(v_rec.selected_change_ids))
						or exists (
							select 1
							from jsonb_array_elements_text(coalesce(j.payload -> 'changeIds', '[]'::jsonb)) as x
							where x::uuid = any(v_rec.selected_change_ids)
						)
					)$old$,
$new$					and j.kind in ('land_change', 'undo_change', 'restore_history')
					and j.status in ('queued', 'running')
					and (
						j.kind = 'restore_history'
						or (j.payload ? 'changeId' and (j.payload ->> 'changeId')::uuid = any(v_rec.selected_change_ids))
						or exists (
							select 1
							from jsonb_array_elements_text(coalesce(j.payload -> 'changeIds', '[]'::jsonb)) as x
							where x::uuid = any(v_rec.selected_change_ids)
						)
					)$new$,
$old$							'reconciliationId', v_rec.id,
							'autoPublish', (v_surface.auto_publish or coalesce(v_rec.auto_publish_after, false))$old$,
$new$							'reconciliationId', v_rec.id,
							'autoPublish', (v_surface.auto_publish or coalesce(v_rec.auto_publish_after, false) or (public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon) and v_surface.source_kind = 'code_repo')),
							'directApply', public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon)$new$
	]
);

select pg_temp.sdah_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	array[
$old$			if v_expired_job.kind = 'land_change' then
				update public.qorpera_surface_changes
				set status = 'staged'
				where id in (
					select x::uuid
					from jsonb_array_elements_text(coalesce(v_expired_job.payload -> 'changeIds', '[]'::jsonb)) as x
				) and surface_id = v_expired_job.surface_id and status = 'merging';

				if v_expired_job.session_id is not null then
					perform public.qorpera_evaluate_surface_session_lifecycle(v_expired_job.session_id);
				end if;$old$,
$new$			if v_expired_job.kind = 'land_change' then
				update public.qorpera_surface_changes
				set status = 'staged'
				where id in (
					select x::uuid
					from jsonb_array_elements_text(coalesce(v_expired_job.payload -> 'changeIds', '[]'::jsonb)) as x
				) and surface_id = v_expired_job.surface_id and status = 'merging';

				if v_expired_job.session_id is not null then
					if exists (
						select 1
						from public.qorpera_surfaces sf
						where sf.id = v_expired_job.surface_id
							and public.qorpera_surface_is_direct_apply(sf.archetype, sf.source_kind, sf.surface_kind, sf.slug, sf.icon)
					) then
						update public.qorpera_surface_sessions
						set state = 'failed', updated_at = v_now
						where id = v_expired_job.session_id
							and not is_internal
							and state = 'ready';
						insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
						values (
							v_expired_job.profile_id,
							v_expired_job.session_id,
							'system',
							'Applying changes timed out after worker retry. Reply to retry.'
						);
					end if;
					perform public.qorpera_evaluate_surface_session_lifecycle(v_expired_job.session_id);
				end if;$new$,
$old$		where j.kind in ('land_change', 'undo_change')
			and j.status = 'queued'
			and not public.qorpera_surface_company_paused(j.profile_id)
			and (
				v_lane = 'all'
				or (v_lane = 'sessions' and surf.source_kind = 'native_ops')
				or (v_lane = 'folder' and surf.source_kind = 'folder')
				or (v_lane = 'code_repo' and surf.source_kind = 'code_repo')
			)
			and not exists (
				select 1 from public.qorpera_surface_jobs running_j
				where running_j.surface_id = j.surface_id
					and running_j.kind in ('land_change', 'undo_change')
					and running_j.status = 'running'
			)$old$,
$new$		where j.kind in ('land_change', 'undo_change', 'restore_history')
			and j.status = 'queued'
			and not public.qorpera_surface_company_paused(j.profile_id)
			and (
				v_lane = 'all'
				or (v_lane = 'sessions' and surf.source_kind = 'native_ops')
				or (v_lane = 'folder' and surf.source_kind = 'folder')
				or (v_lane = 'code_repo' and surf.source_kind = 'code_repo')
			)
			and not exists (
				select 1 from public.qorpera_surface_jobs running_j
				where running_j.surface_id = j.surface_id
					and running_j.kind in ('land_change', 'undo_change', 'restore_history')
					and running_j.status = 'running'
			)$new$,
$old$		where j.status = 'queued'
			and not exists (
				select 1 from public.qorpera_surface_jobs running_j
				where running_j.surface_id = j.surface_id
					and running_j.kind in ('land_change', 'undo_change')
					and running_j.status = 'running'
			)$old$,
$new$		where j.status = 'queued'
			and not exists (
				select 1 from public.qorpera_surface_jobs running_j
				where running_j.surface_id = j.surface_id
					and running_j.kind in ('land_change', 'undo_change', 'restore_history')
					and running_j.status = 'running'
			)$new$,
$old$			and not exists (
				select 1 from public.qorpera_surface_jobs active_j
				where active_j.surface_id = j.surface_id
					and (
						(active_j.kind in ('land_change', 'undo_change') and active_j.status in ('queued', 'running'))
						or (active_j.kind = 'publish_surface' and active_j.status = 'running')
					)
			)
		order by j.surface_id, j.created_at asc, j.id asc$old$,
$new$			and not exists (
				select 1 from public.qorpera_surface_jobs active_j
				where active_j.surface_id = j.surface_id
					and (
						(active_j.kind in ('land_change', 'undo_change', 'restore_history') and active_j.status in ('queued', 'running'))
						or (active_j.kind = 'publish_surface' and active_j.status = 'running')
					)
			)
		order by j.surface_id, j.created_at asc, j.id asc$new$,
$old$		where j.status = 'queued'
			and not exists (
				select 1 from public.qorpera_surface_jobs active_j
				where active_j.surface_id = j.surface_id
					and (
						(active_j.kind in ('land_change', 'undo_change') and active_j.status in ('queued', 'running'))
						or (active_j.kind = 'publish_surface' and active_j.status = 'running')
					)
			)$old$,
$new$		where j.status = 'queued'
			and not exists (
				select 1 from public.qorpera_surface_jobs active_j
				where active_j.surface_id = j.surface_id
					and (
						(active_j.kind in ('land_change', 'undo_change', 'restore_history') and active_j.status in ('queued', 'running'))
						or (active_j.kind = 'publish_surface' and active_j.status = 'running')
					)
			)$new$,
$old$					where running_j.surface_id = j.surface_id
						and running_j.kind in ('cleanup_session', 'land_change', 'undo_change')
						and running_j.status = 'running'$old$,
$new$					where running_j.surface_id = j.surface_id
						and running_j.kind in ('cleanup_session', 'land_change', 'undo_change', 'restore_history')
						and running_j.status = 'running'$new$
	]
);

create function public.qorpera_step_surface_history(
	p_surface_id uuid,
	p_direction text
)
returns jsonb
language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_dir text := lower(btrim(coalesce(p_direction, '')));
	v_surface public.qorpera_surfaces%rowtype;
	v_user_id uuid;
	v_rev public.qorpera_surface_revisions%rowtype;
	v_to_seq integer;
	v_job_id uuid;
	v_payload jsonb;
begin
	if p_surface_id is null or v_dir not in ('back', 'forward') then
		raise exception 'Surface history step requires a valid surfaceId and direction (back or forward)' using errcode = '22023';
	end if;

	select * into v_surface from public.qorpera_surfaces where id = p_surface_id for update;
	if v_surface.id is null then
		raise exception 'Surface not found' using errcode = 'P0002';
	end if;
	v_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);
	perform public.qorpera_assert_surfaces_enabled();

	if v_surface.status <> 'active' then
		raise exception 'This interface is not active' using errcode = '55000';
	end if;
	if not public.qorpera_surface_is_direct_apply(v_surface.archetype, v_surface.source_kind, v_surface.surface_kind, v_surface.slug, v_surface.icon) then
		raise exception 'History stepping is only supported on direct-apply interfaces' using errcode = '22023';
	end if;

	if exists (
		select 1 from public.qorpera_surface_jobs j
		where j.surface_id = p_surface_id
			and j.kind in ('land_change', 'undo_change', 'restore_history')
			and j.status in ('queued', 'running')
	) then
		raise exception 'Wait for the current update to finish before stepping history' using errcode = '55000';
	end if;

	if v_dir = 'back' then
		if v_surface.history_cursor_seq <= 0 then
			raise exception 'No earlier version to step back to' using errcode = '55000';
		end if;
		select * into v_rev
		from public.qorpera_surface_revisions r
		where r.surface_id = p_surface_id
			and r.superseded_at is null
			and r.seq = v_surface.history_cursor_seq
		limit 1;
		if v_rev.id is null then
			raise exception 'No earlier version to step back to' using errcode = '55000';
		end if;
		v_to_seq := v_surface.history_cursor_seq - 1;
	else
		select * into v_rev
		from public.qorpera_surface_revisions r
		where r.surface_id = p_surface_id
			and r.superseded_at is null
			and r.seq = v_surface.history_cursor_seq + 1
		limit 1;
		if v_rev.id is null then
			raise exception 'No newer version to step forward to' using errcode = '55000';
		end if;
		v_to_seq := v_surface.history_cursor_seq + 1;
	end if;

	if v_surface.source_kind = 'folder' then
		if nullif(btrim(coalesce(v_rev.folder_snapshot_id, '')), '') is null then
			raise exception 'Folder snapshot is unavailable for this revision' using errcode = '55000';
		end if;
		v_payload := jsonb_build_object(
			'direction', v_dir,
			'fromSeq', v_surface.history_cursor_seq,
			'toSeq', v_to_seq,
			'revisionId', v_rev.id,
			'snapshotId', v_rev.folder_snapshot_id,
			'applySide', case when v_dir = 'back' then 'before' else 'after' end,
			'title', v_rev.title
		);
	elsif v_surface.source_kind = 'code_repo' then
		if coalesce(v_rev.main_before, '') !~ '^[0-9a-f]{40}$'
			or coalesce(v_rev.main_after, '') !~ '^[0-9a-f]{40}$' then
			raise exception 'Git revision commits are unavailable for this step' using errcode = '55000';
		end if;
		v_payload := jsonb_build_object(
			'direction', v_dir,
			'fromSeq', v_surface.history_cursor_seq,
			'toSeq', v_to_seq,
			'revisionId', v_rev.id,
			'fromSha', case when v_dir = 'back' then v_rev.main_after else v_rev.main_before end,
			'targetSha', case when v_dir = 'back' then v_rev.main_before else v_rev.main_after end,
			'expectMainSha', case when coalesce(v_surface.live_head_sha, '') ~ '^[0-9a-f]{40}$' then v_surface.live_head_sha else null end,
			'title', case when v_dir = 'back' then left('Revert ' || v_rev.title, 180) else left('Restore ' || v_rev.title, 180) end
		);
	else
		raise exception 'History stepping is unsupported for this source kind' using errcode = '22023';
	end if;

	insert into public.qorpera_surface_jobs(
		profile_id, surface_id, session_id, kind, payload, requested_by_user_id
	)
	values (
		v_surface.profile_id, v_surface.id, null, 'restore_history', v_payload, v_user_id
	)
	returning id into v_job_id;

	return jsonb_build_object(
		'surfaceId', v_surface.id,
		'jobId', v_job_id,
		'direction', v_dir,
		'fromSeq', v_surface.history_cursor_seq,
		'toSeq', v_to_seq,
		'history', public.qorpera_surface_history_json(v_surface)
	);
end $$;
revoke all on function public.qorpera_step_surface_history(uuid, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_step_surface_history(uuid, text)
	to authenticated;

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid in (select oid from sdah_before)
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930960000: patched function has an API owner: %', v_owner;
		end if;
		execute format('grant execute on function public.qorpera_surface_is_direct_apply(text, text, text, text, text), public.qorpera_surface_history_json(public.qorpera_surfaces), public.qorpera_evaluate_surface_session_lifecycle(uuid) to %I', v_owner);
		execute format('grant select, insert, update on public.qorpera_surface_revisions, public.qorpera_surface_jobs, public.qorpera_surface_changes, public.qorpera_surfaces, public.qorpera_surface_sessions, public.qorpera_surface_session_messages, public.qorpera_surface_reconciliations to %I', v_owner);
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc p
	join sdah_before b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930960000: function metadata changed for %', v_bad;
	end if;
end $$;

drop function pg_temp.sdah_patch(regprocedure, text[]);
drop table sdah_before;
