set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)') is null
		or to_regprocedure('public.qorpera_surface_fail_reconciliation(uuid,text,uuid)') is null
		or to_regprocedure('public.qorpera_surface_preview_build_settle(uuid)') is null
		or to_regprocedure('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)') is null
		or to_regprocedure('public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)') is null
		or to_regprocedure('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)') is null
		or to_regprocedure('public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)') is null then
		raise exception '20260930942000 requires earlier surface and hosting migrations first';
	end if;
	if pg_get_functiondef('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure)
		like '%cs.lease_until > p_now - interval ''2 minutes''%' then
		raise exception '20260930942000_coding_lease_and_reconciliation_reliability is already applied';
	end if;
end $$;

create temp table clrr_before as
select oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc p
where p.pronamespace = 'public'::regnamespace
	and p.oid = any(array[
		'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
		'public.qorpera_surface_fail_reconciliation(uuid,text,uuid)'::regprocedure,
		'public.qorpera_surface_preview_build_settle(uuid)'::regprocedure,
		'public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
		'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
		'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
		'public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)'::regprocedure
	]);

create function pg_temp.clrr_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930942000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.clrr_patch(
	'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	array[
$old$	where s.state in ('running', 'reconciling_running')
		-- WHY: 20260930860000 exempts healthy queued/input_ready coding sessions for 30 minutes so queue waits do not prematurely fail.
		and not exists (
			select 1 from public.qorpera_coding_sessions cs
			where cs.worker_id = s.worker_id
				and (
					(cs.phase in ('preparing', 'running', 'publishing')
						and cs.lease_until is not null
						and cs.lease_until > p_now)
					or (cs.phase in ('queued', 'input_ready')
						and coalesce(cs.updated_at, cs.created_at) > p_now - interval '30 minutes')
				)
		)$old$,
$new$	where s.state in ('running', 'reconciling_running')
		-- WHY: 20260930860000 exempts healthy queued/input_ready coding sessions for 30 minutes so queue waits do not prematurely fail.
		and not exists (
			select 1 from public.qorpera_coding_sessions cs
			where cs.worker_id = s.worker_id
				and (
					(cs.phase in ('preparing', 'running', 'publishing')
						and cs.lease_until is not null
						and cs.lease_until > p_now - interval '2 minutes')
					or (cs.phase in ('queued', 'input_ready')
						and coalesce(cs.updated_at, cs.created_at) > p_now - interval '30 minutes')
				)
		)
		and not (
			wk.run_id is not null
			and exists (
				select 1
				from public.qorpera_execution_runs er_live
				join public.qorpera_runner_jobs rj_live on rj_live.id = er_live.job_id
				where er_live.id = wk.run_id
					and rj_live.status = 'leased'
					and rj_live.lease_expires_at is not null
					and rj_live.lease_expires_at > p_now
			)
		)$new$,
$old$		where s.profile_id = v_profile_id
			and s.state in ('running', 'reconciling_running')
			and not exists (
				select 1 from public.qorpera_coding_sessions cs
				where cs.worker_id = s.worker_id
					and (
						(cs.phase in ('preparing', 'running', 'publishing')
							and cs.lease_until is not null
							and cs.lease_until > p_now)
						or (cs.phase in ('queued', 'input_ready')
							and coalesce(cs.updated_at, cs.created_at) > p_now - interval '30 minutes')
					)
			)$old$,
$new$		where s.profile_id = v_profile_id
			and s.state in ('running', 'reconciling_running')
			and not exists (
				select 1 from public.qorpera_coding_sessions cs
				where cs.worker_id = s.worker_id
					and (
						(cs.phase in ('preparing', 'running', 'publishing')
							and cs.lease_until is not null
							and cs.lease_until > p_now - interval '2 minutes')
						or (cs.phase in ('queued', 'input_ready')
							and coalesce(cs.updated_at, cs.created_at) > p_now - interval '30 minutes')
					)
			)
			and not (
				wk.run_id is not null
				and exists (
					select 1
					from public.qorpera_execution_runs er_live
					join public.qorpera_runner_jobs rj_live on rj_live.id = er_live.job_id
					where er_live.id = wk.run_id
						and rj_live.status = 'leased'
						and rj_live.lease_expires_at is not null
						and rj_live.lease_expires_at > p_now
				)
			)$new$,
$old$			if v_cs.worker_id is not null
				and (
					(v_cs.phase in ('preparing', 'running', 'publishing')
						and v_cs.lease_until is not null
						and v_cs.lease_until > p_now)
					or (v_cs.phase in ('queued', 'input_ready')
						and coalesce(v_cs.updated_at, v_cs.created_at) > p_now - interval '30 minutes')
				) then
				continue;
			end if;$old$,
$new$			if v_cs.worker_id is not null
				and (
					(v_cs.phase in ('preparing', 'running', 'publishing')
						and v_cs.lease_until is not null
						and v_cs.lease_until > p_now - interval '2 minutes')
					or (v_cs.phase in ('queued', 'input_ready')
						and coalesce(v_cs.updated_at, v_cs.created_at) > p_now - interval '30 minutes')
				) then
				continue;
			end if;$new$,
$old$			v_wk := null;
			if v_ss.wake_id is not null then
				select * into v_wk from public.qorpera_wake_occurrences where id = v_ss.wake_id;
			end if;$old$,
$new$			v_wk := null;
			if v_ss.wake_id is not null then
				select * into v_wk from public.qorpera_wake_occurrences where id = v_ss.wake_id;
				if v_wk.run_id is not null and exists (
					select 1
					from public.qorpera_execution_runs er_live
					join public.qorpera_runner_jobs rj_live on rj_live.id = er_live.job_id
					where er_live.id = v_wk.run_id
						and rj_live.status = 'leased'
						and rj_live.lease_expires_at is not null
						and rj_live.lease_expires_at > p_now
				) then
					continue;
				end if;
			end if;$new$,
$old$			if v_ss.retry_count < 1 then$old$,
$new$			if v_ss.retry_count < 1 or (v_ss.retry_count < 2 and v_cs.phase in ('preparing', 'running', 'publishing')) then$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_surface_fail_reconciliation(uuid,text,uuid)'::regprocedure,
	array[
$old$	update public.qorpera_surface_reconciliations
	set
		status = 'failed',
		error_detail = v_detail,
		auto_approve_after = false,
		auto_publish_after = false,
		updated_at = v_now$old$,
$new$	update public.qorpera_surface_reconciliations
	set
		status = 'failed',
		error_detail = v_detail,
		auto_approve_after = false,
		auto_publish_after = false,
		expires_at = least(expires_at, v_now + interval '2 minutes'),
		updated_at = v_now$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_surface_preview_build_settle(uuid)'::regprocedure,
	array[
$old$	else
		update public.qorpera_surface_previews p
		set
			status = 'composing',
			attempts = 0,
			lease_expires_at = null,
			lease_token = null,
			expires_at = case when public.qorpera_surface_preview_selected(p.id) then p.expires_at else least(p.expires_at, v_now) end,
			updated_at = v_now
		where p.build_id = v_build.id and p.status = 'building' and p.lease_token is null;
	end if;$old$,
$new$	elsif v_build.state = 'built' and coalesce(v_build.defer_settle, false) then
		update public.qorpera_surface_previews p
		set
			status = 'composing',
			attempts = 0,
			lease_expires_at = null,
			lease_token = null,
			expires_at = case
				when public.qorpera_surface_preview_selected(p.id) then greatest(p.expires_at, v_now + interval '30 minutes')
				else greatest(p.expires_at, v_now + interval '15 minutes')
			end,
			updated_at = v_now
		where p.build_id = v_build.id and p.status = 'building' and p.lease_token is null;
	else
		update public.qorpera_surface_previews p
		set
			status = 'composing',
			attempts = 0,
			lease_expires_at = null,
			lease_token = null,
			expires_at = case when public.qorpera_surface_preview_selected(p.id) then p.expires_at else least(p.expires_at, v_now) end,
			updated_at = v_now
		where p.build_id = v_build.id and p.status = 'building' and p.lease_token is null;
	end if;$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
	array[
$old$	update public.qorpera_surface_previews
	set
		status = v_next_status,
		composite_tree_sha = coalesce(p_composite_tree_sha, composite_tree_sha),
		site_version_id = coalesce(p_site_version_id, site_version_id),
		conflict_report = v_next_conflict,
		error_detail = v_next_error,
		lease_expires_at = null,
		lease_token = null,
		updated_at = clock_timestamp()$old$,
$new$	update public.qorpera_surface_previews
	set
		status = v_next_status,
		composite_tree_sha = coalesce(p_composite_tree_sha, composite_tree_sha),
		site_version_id = coalesce(p_site_version_id, site_version_id),
		conflict_report = v_next_conflict,
		error_detail = v_next_error,
		lease_expires_at = null,
		lease_token = null,
		expires_at = case
			when v_next_status in ('composing', 'reconciling') then greatest(expires_at, clock_timestamp() + interval '30 minutes')
			else expires_at
		end,
		updated_at = clock_timestamp()$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)'::regprocedure,
	array[
$old$		if v_surface.source_kind = 'code_repo' and v_rec.reconciled_commit_sha is not null then
			update public.qorpera_surface_previews p
			set
				status = 'composing',
				conflict_report = null,
				error_detail = null,
				lease_expires_at = null,
				lease_token = null,
				attempts = 0,
				updated_at = v_now$old$,
$new$		if v_surface.source_kind = 'code_repo' and v_rec.reconciled_commit_sha is not null then
			update public.qorpera_surface_previews p
			set
				status = 'composing',
				conflict_report = null,
				error_detail = null,
				lease_expires_at = null,
				lease_token = null,
				attempts = 0,
				expires_at = greatest(p.expires_at, v_now + interval '30 minutes'),
				updated_at = v_now$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
	array[
$old$		select ch.session_id
		from public.qorpera_surface_changes ch
		where ch.id in (
			select y::uuid
			from jsonb_array_elements_text(
				case when jsonb_typeof(v_job.payload -> 'changeIds') = 'array' then v_job.payload -> 'changeIds' else '[]'::jsonb end
			) as y
		)
	)
	order by s.id asc
	for update;$old$,
$new$		select ch.session_id
		from public.qorpera_surface_changes ch
		where ch.id in (
			select y::uuid
			from jsonb_array_elements_text(
				case when jsonb_typeof(v_job.payload -> 'changeIds') = 'array' then v_job.payload -> 'changeIds' else '[]'::jsonb end
			) as y
		)
		union
		select r.session_id
		from public.qorpera_surface_reconciliations r
		where r.surface_id = v_job.surface_id
			and r.session_id is not null
			and r.status in ('queued', 'running')
			and r.selected_change_ids && coalesce(
				(
					select array_agg(y::uuid)
					from jsonb_array_elements_text(
						case when jsonb_typeof(v_job.payload -> 'changeIds') = 'array' then v_job.payload -> 'changeIds' else '[]'::jsonb end
					) as y
				),
				'{}'::uuid[]
			)
	)
	order by s.id asc
	for update;$new$,
$old$			where id = any(v_change_ids)
				and surface_id = v_job.surface_id
				and status in ('merging', 'staged', 'conflicted');
			get diagnostics v_merged_count = row_count;$old$,
$new$			where id = any(v_change_ids)
				and surface_id = v_job.surface_id
				and status in ('merging', 'staged', 'conflicted');
			get diagnostics v_merged_count = row_count;

			if coalesce(cardinality(v_change_ids), 0) > 0 then
				update public.qorpera_surface_sessions s
				set
					state = 'discarded',
					lease_token = null,
					lease_expires_at = null,
					wake_id = null,
					closed_at = clock_timestamp(),
					updated_at = clock_timestamp()
				where s.surface_id = v_job.surface_id
					and s.is_internal
					and s.state in ('reconciling', 'reconciling_running', 'queued', 'running')
					and exists (
						select 1
						from public.qorpera_surface_reconciliations r
						where r.surface_id = v_job.surface_id
							and r.session_id = s.id
							and r.status in ('queued', 'running')
							and r.selected_change_ids && v_change_ids
					);

				with superseded as (
					update public.qorpera_surface_reconciliations r
					set
						status = 'failed',
						error_detail = 'Superseded: selected changes merged',
						auto_approve_after = false,
						auto_publish_after = false,
						expires_at = clock_timestamp(),
						updated_at = clock_timestamp()
					where r.surface_id = v_job.surface_id
						and r.status in ('queued', 'running')
						and r.selected_change_ids && v_change_ids
					returning r.selected_change_ids
				)
				update public.qorpera_surface_previews p
				set
					status = 'failed',
					conflict_report = null,
					error_detail = 'Superseded: selected changes merged',
					lease_expires_at = null,
					lease_token = null,
					updated_at = clock_timestamp()
				where p.surface_id = v_job.surface_id
					and p.status = 'reconciling'
					and exists (
						select 1
						from superseded s
						where (
							select array_agg(x order by x) from unnest(p.selected_change_ids) as x
						) = (
							select array_agg(y order by y) from unnest(s.selected_change_ids) as y
						)
					);
			end if;$new$
	]
);

select pg_temp.clrr_patch(
	'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
	array[
$old$	if v_rec_id is not null then
		if v_rec_ready or not v_rec_owned then$old$,
$new$	if v_rec_id is not null then
		if not v_rec_ready and v_rec_owned and not exists (
			select 1
			from public.qorpera_surface_reconciliations r
			join public.qorpera_surface_changes ch
				on ch.surface_id = r.surface_id
				and ch.id = any(r.selected_change_ids)
			where r.id = v_rec_id
				and ch.status in ('staged', 'conflicted', 'merging')
		) then
			with superseded as (
				update public.qorpera_surface_reconciliations
				set
					status = 'failed',
					error_detail = 'Superseded: selected changes already resolved',
					auto_approve_after = false,
					auto_publish_after = false,
					expires_at = clock_timestamp(),
					updated_at = clock_timestamp()
				where id = v_rec_id
					and session_id = p_session_id
					and status in ('queued', 'running')
				returning surface_id, selected_change_ids
			)
			update public.qorpera_surface_previews p
			set
				status = 'failed',
				conflict_report = null,
				error_detail = 'Superseded: selected changes already resolved',
				lease_expires_at = null,
				lease_token = null,
				updated_at = clock_timestamp()
			from superseded s
			where p.surface_id = s.surface_id
				and p.status = 'reconciling'
				and (
					select array_agg(x order by x) from unnest(p.selected_change_ids) as x
				) = (
					select array_agg(y order by y) from unnest(s.selected_change_ids) as y
				);
			v_rec_owned := false;
		end if;
		if v_rec_ready or not v_rec_owned then$new$
	]
);

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = 'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930942000 function has an API owner: %', v_owner;
		end if;
		execute format('grant select on public.qorpera_execution_runs, public.qorpera_runner_jobs to %I', v_owner);
	end loop;

	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = 'public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930942000 function has an API owner: %', v_owner;
		end if;
		execute format('grant select, update on public.qorpera_surface_reconciliations, public.qorpera_surface_sessions, public.qorpera_surface_previews to %I', v_owner);
	end loop;

	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = 'public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930942000 function has an API owner: %', v_owner;
		end if;
		execute format('grant select on public.qorpera_surface_changes to %I', v_owner);
		execute format('grant select, update on public.qorpera_surface_reconciliations, public.qorpera_surface_previews to %I', v_owner);
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join clrr_before as b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930942000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.clrr_patch(regprocedure, text[]);
drop table clrr_before;
