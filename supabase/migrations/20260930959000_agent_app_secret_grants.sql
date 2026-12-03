set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)') is not null then
		raise exception '20260930959000_agent_app_secret_grants is already applied';
	end if;
	if to_regclass('public.qorpera_app_secret_grants') is null
		or to_regclass('public.qorpera_coding_executors') is null
		or to_regclass('public.qorpera_surface_previews') is null
		or to_regclass('public.qorpera_surface_jobs') is null
		or to_regclass('public.qorpera_native_host_calls') is null
		or to_regprocedure('public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)') is null
		or to_regprocedure('public.qorpera_list_app_secrets(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_surface_ensure_site(uuid)') is null
		or to_regprocedure('public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)') is null
		or to_regprocedure('public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamptz)') is null
		or to_regprocedure('public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null then
		raise exception '20260930959000 requires app secret grants, surface runtime config, and coding admission migrations';
	end if;
end $$;

alter table public.qorpera_app_secret_grants
	add column if not exists issued_by_agent boolean not null default false;

do $$
declare v_types text[];
begin
	select array_agg(m.value[1] order by m.ordinality) into v_types
	from pg_constraint as c
	cross join lateral regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g')
		with ordinality as m(value, ordinality)
	where c.conrelid = 'public.qorpera_cloud_secret_audit_events'::regclass
		and c.conname = 'qorpera_cloud_secret_audit_events_event_type_check';
	if v_types is null or not ('app_secret_grant_issued' = any(v_types)) then
		raise exception '20260930959000: unexpected audit event types: %', v_types;
	end if;
	if not ('app_secret_agent_grant_issued' = any(v_types)) then
		v_types := v_types || array['app_secret_agent_grant_issued'];
	end if;
	if not ('app_secret_agent_grant_revoked' = any(v_types)) then
		v_types := v_types || array['app_secret_agent_grant_revoked'];
	end if;
	execute format('alter table public.qorpera_cloud_secret_audit_events
		drop constraint qorpera_cloud_secret_audit_events_event_type_check,
		add constraint qorpera_cloud_secret_audit_events_event_type_check check (event_type in (%s))',
		(select string_agg(quote_literal(t), ', ' order by o)
			from unnest(v_types) with ordinality as u(t, o)));
end $$;

create temp table aasg_before as
select p.oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc as p
where p.pronamespace = 'public'::regnamespace
	and p.oid = any(array[
		'public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)'::regprocedure,
		'public.qorpera_list_app_secrets(uuid,uuid)'::regprocedure,
		'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
		'public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamptz)'::regprocedure,
		'public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)'::regprocedure,
		'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure
	]);

create function pg_temp.aasg_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	if coalesce(cardinality(p_pairs), 0) = 0 or cardinality(p_pairs) % 2 <> 0 then
		raise exception '20260930959000 invalid patch pairs for %', p_target::text;
	end if;
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930959000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.aasg_patch(
	'public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)'::regprocedure,
	array[
		$old$	if not public.qorpera_code_care_holder(v_site.environment_id, p_executor_owner, p_machine_id_sha256) then
		raise exception 'hosted app site is unavailable to this executor' using errcode = '42501';
	end if;$old$,
		$new$	if not exists (
		select 1
		from public.qorpera_coding_executors as executor
		where executor.environment_id = v_site.environment_id
			and executor.enabled
			and executor.owner = p_executor_owner
			and executor.nas_machine_id_sha256 = p_machine_id_sha256
	) then
		raise exception 'hosted app site is unavailable to this executor' using errcode = '42501';
	end if;$new$
	]
);

select pg_temp.aasg_patch(
	'public.qorpera_list_app_secrets(uuid,uuid)'::regprocedure,
	array[
		$old$				'issuedByUserId', app_grant.issued_by_user_id,
				'createdAt', app_grant.created_at$old$,
		$new$				'issuedByUserId', app_grant.issued_by_user_id,
				'issuedByAgent', app_grant.issued_by_agent,
				'createdAt', app_grant.created_at$new$
	]
);

select pg_temp.aasg_patch(
	'public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)'::regprocedure,
	array[
		$old$	elsif jsonb_array_length(v_catalog -> 'tools') not between (case when v_is_claude then 1 else 4 end) and (case when v_is_surface then 11 else 7 end)
		or exists (
			select 1 from jsonb_array_elements(v_catalog -> 'tools') tool
			where tool ->> 'name' not in ('coding_run_command','coding_read_command','coding_cancel_command','coding_finish','coding_ask','make_picture','company_search')
				and not (v_is_surface and tool ->> 'name' in ('coding_record_change', 'coding_view_attachment', 'coding_publish_artifact', 'coding_report_progress'))
		) then$old$,
		$new$	elsif jsonb_array_length(v_catalog -> 'tools') not between (case when v_is_claude then 1 else 4 end) and (case when v_is_surface then 12 else 7 end)
		or exists (
			select 1 from jsonb_array_elements(v_catalog -> 'tools') tool
			where tool ->> 'name' not in ('coding_run_command','coding_read_command','coding_cancel_command','coding_finish','coding_ask','make_picture','company_search')
				and not (v_is_surface and tool ->> 'name' in ('coding_record_change', 'coding_view_attachment', 'coding_publish_artifact', 'coding_report_progress', 'configure_surface_runtime'))
		) then$new$
	]
);

select pg_temp.aasg_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'place_phone_call','read_phone_call',$old$,
		$new$'place_phone_call','read_phone_call','configure_surface_runtime',$new$
	]
);

select pg_temp.aasg_patch(
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	array[
		$old$			payload = (coalesce(j.payload, '{}'::jsonb) - 'liveHeadSha' - 'requestedHeadSha')
				|| jsonb_strip_nulls(jsonb_build_object(
					'liveHeadSha', coalesce(picked.live_head_sha, nullif(j.payload ->> 'liveHeadSha', ''))
				))
				|| jsonb_build_object(
					'includedChangeIds', coalesce(
						(
							select jsonb_agg(ch.id order by ch.resolved_at asc nulls last, ch.id asc)
							from public.qorpera_surface_changes ch
							where ch.surface_id = j.surface_id
								and ch.status = 'merged'
								and ch.published_at is null
						),
						'[]'::jsonb
					),
					'claimedAt', v_now
				),$old$,
		$new$			payload = (coalesce(j.payload, '{}'::jsonb) - 'liveHeadSha' - 'requestedHeadSha')
				|| jsonb_strip_nulls(jsonb_build_object(
					'liveHeadSha', coalesce(nullif(j.payload ->> 'pinnedHeadSha', ''), picked.live_head_sha, nullif(j.payload ->> 'liveHeadSha', ''))
				))
				|| jsonb_build_object(
					'includedChangeIds', case
						when nullif(j.payload ->> 'pinnedHeadSha', '') is not null then '[]'::jsonb
						else coalesce(
							(
								select jsonb_agg(ch.id order by ch.resolved_at asc nulls last, ch.id asc)
								from public.qorpera_surface_changes ch
								where ch.surface_id = j.surface_id
									and ch.status = 'merged'
									and ch.published_at is null
							),
							'[]'::jsonb
						)
					end,
					'claimedAt', v_now
				),$new$,
		$old$				'siteId', surf.site_id,
				'liveHeadSha', surf.live_head_sha,
				'payload', j.payload$old$,
		$new$				'siteId', surf.site_id,
				'liveHeadSha', coalesce(nullif(j.payload ->> 'pinnedHeadSha', ''), surf.live_head_sha),
				'payload', j.payload$new$
	]
);

select pg_temp.aasg_patch(
	'public.qorpera_surface_finalize_publish(public.qorpera_surface_jobs,text,timestamptz)'::regprocedure,
	array[
		$old$	v_effective_sha := coalesce(nullif(btrim(coalesce(p_published_head_sha, '')), ''), v_surface.live_head_sha);
	v_head_matches := v_surface.live_head_sha is null or v_effective_sha is not distinct from v_surface.live_head_sha;$old$,
		$new$	if nullif(p_job.payload ->> 'pinnedHeadSha', '') is not null then
		select exists (
			select 1
			from public.qorpera_surface_jobs q
			where q.surface_id = p_job.surface_id
				and q.kind = 'publish_surface'
				and q.status = 'queued'
				and q.id <> p_job.id
		) into v_has_queued_publish;

		update public.qorpera_surfaces
		set
			publish_status = case when v_has_queued_publish then 'publishing' else 'idle' end,
			last_publish_error = null,
			updated_at = p_now
		where id = p_job.surface_id;
		return;
	end if;

	v_effective_sha := coalesce(nullif(btrim(coalesce(p_published_head_sha, '')), ''), v_surface.live_head_sha);
	v_head_matches := v_surface.live_head_sha is null or v_effective_sha is not distinct from v_surface.live_head_sha;$new$
	]
);

create function public.qorpera_surface_trigger_runtime_refresh(
	p_surface_id uuid,
	p_requested_by_user_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '3s'
as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_has_live boolean := false;
	v_queued_job public.qorpera_surface_jobs%rowtype;
	v_redeploy_queued boolean := false;
	v_previews_refreshed integer := 0;
	v_now timestamptz := clock_timestamp();
begin
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id for update;
	if v_surface.id is null or v_surface.source_kind <> 'code_repo' or v_surface.repository_key is null then
		return jsonb_build_object('redeployQueued', false, 'previewsRefreshed', 0);
	end if;

	update public.qorpera_surface_previews as p
	set
		status = 'composing',
		build_id = null,
		attempts = 0,
		lease_expires_at = null,
		lease_token = null,
		error_detail = null,
		expires_at = greatest(p.expires_at, v_now + interval '30 minutes'),
		updated_at = v_now
	where p.surface_id = v_surface.id
		and p.status = 'ready'
		and p.expires_at > v_now;
	get diagnostics v_previews_refreshed = row_count;

	v_has_live := nullif(btrim(coalesce(v_surface.published_head_sha, '')), '') is not null;

	if v_has_live then
		update public.qorpera_surfaces
		set
			publish_status = 'publishing',
			last_publish_error = null,
			updated_at = v_now
		where id = v_surface.id;

		select j.* into v_queued_job
		from public.qorpera_surface_jobs as j
		where j.surface_id = v_surface.id
			and j.kind = 'publish_surface'
			and j.status = 'queued'
		order by j.created_at asc, j.id asc
		limit 1
		for update skip locked;

		if v_queued_job.id is not null then
			if nullif(v_queued_job.payload ->> 'pinnedHeadSha', '') is not null then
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
		else
			insert into public.qorpera_surface_jobs(
				profile_id, surface_id, kind, payload, requested_by_user_id
			)
			values (
				v_surface.profile_id, v_surface.id, 'publish_surface',
				jsonb_build_object(
					'repositoryKey', v_surface.repository_key,
					'pinnedHeadSha', v_surface.published_head_sha,
					'reason', 'runtime_config_changed'
				),
				p_requested_by_user_id
			);
		end if;
		v_redeploy_queued := true;
	end if;

	return jsonb_build_object(
		'redeployQueued', v_redeploy_queued,
		'previewsRefreshed', v_previews_refreshed
	);
end $$;

revoke all on function public.qorpera_surface_trigger_runtime_refresh(uuid, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_native_surface_configure_runtime(
	p_profile_id uuid,
	p_surface_id uuid default null,
	p_surface_slug text default null,
	p_session_id uuid default null,
	p_lease_token uuid default null,
	p_action text default 'inspect',
	p_grant_secret_names text[] default null,
	p_revoke_secret_names text[] default null,
	p_runtime_env_config jsonb default null,
	p_linked_database_name text default null,
	p_clear_linked_database boolean default false,
	p_redeploy boolean default true
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '3s'
as $$
declare
	v_action text := lower(btrim(coalesce(p_action, 'inspect')));
	v_slug text := nullif(lower(btrim(coalesce(p_surface_slug, ''))), '');
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_site public.qorpera_company_sites%rowtype;
	v_site_id uuid;
	v_env_id uuid;
	v_grant_names text[] := '{}'::text[];
	v_revoke_names text[] := '{}'::text[];
	v_name text;
	v_secret public.qorpera_cloud_secrets%rowtype;
	v_grant public.qorpera_app_secret_grants%rowtype;
	v_revoked_row record;
	v_issuer_user_id uuid;
	v_target_env text;
	v_clean_env jsonb;
	v_entry record;
	v_val text;
	v_env_count integer := 0;
	v_db_name text;
	v_next_db text;
	v_changed boolean := false;
	v_granted_names text[] := '{}'::text[];
	v_revoked_names text[] := '{}'::text[];
	v_refresh jsonb := jsonb_build_object('redeployQueued', false, 'previewsRefreshed', 0);
	v_grants jsonb := '[]'::jsonb;
	v_available jsonb := '[]'::jsonb;
begin
	if auth.role() is distinct from 'service_role' and session_user not in ('postgres', 'service_role') then
		raise exception 'Surface runtime configuration requires service_role' using errcode = '42501';
	end if;
	if p_profile_id is null then
		raise exception 'Profile id is required' using errcode = '22023';
	end if;
	if v_action not in ('inspect', 'configure') then
		raise exception 'action must be inspect or configure' using errcode = '22023';
	end if;

	perform 1 from public.qorpera_profiles as profile where profile.id = p_profile_id for key share;
	if not found then
		raise exception 'Company profile not found' using errcode = 'P0002';
	end if;
	if public.qorpera_company_deleting(p_profile_id) then
		raise exception 'Company is deleting' using errcode = '55000';
	end if;

	if p_session_id is not null then
		if p_lease_token is null then
			raise exception 'Surface session runtime configuration requires lease token' using errcode = '42501';
		end if;
		select * into v_session
		from public.qorpera_surface_sessions as s
		where s.id = p_session_id and s.profile_id = p_profile_id
		for share;
		if v_session.id is null then
			raise exception 'Surface session does not belong to profile' using errcode = '42501';
		end if;
		if v_session.state not in ('running', 'reconciling_running')
			or v_session.lease_token is distinct from p_lease_token then
			raise exception 'Surface session lease is not active' using errcode = '42501';
		end if;
		if p_surface_id is not null and p_surface_id <> v_session.surface_id then
			raise exception 'Surface session may only configure its own surface' using errcode = '42501';
		end if;
		if v_action = 'configure' then
			select * into v_surface
			from public.qorpera_surfaces as sf
			where sf.id = v_session.surface_id and sf.profile_id = p_profile_id
			for update;
		else
			select * into v_surface
			from public.qorpera_surfaces as sf
			where sf.id = v_session.surface_id and sf.profile_id = p_profile_id;
		end if;
		if v_slug is not null and v_surface.id is not null and v_surface.slug <> v_slug then
			raise exception 'Surface session may only configure its own surface' using errcode = '42501';
		end if;
	else
		if p_surface_id is null and v_slug is null then
			raise exception 'surfaceId or surfaceSlug is required' using errcode = '22023';
		end if;
		if v_action = 'configure' then
			select * into v_surface
			from public.qorpera_surfaces as sf
			where sf.profile_id = p_profile_id
				and (p_surface_id is null or sf.id = p_surface_id)
				and (v_slug is null or sf.slug = v_slug)
			for update;
		else
			select * into v_surface
			from public.qorpera_surfaces as sf
			where sf.profile_id = p_profile_id
				and (p_surface_id is null or sf.id = p_surface_id)
				and (v_slug is null or sf.slug = v_slug);
		end if;
	end if;

	if v_surface.id is null then
		raise exception 'Surface not found' using errcode = 'P0002';
	end if;
	if v_surface.status = 'archived' then
		raise exception 'Surface is archived' using errcode = '55000';
	end if;
	if v_surface.source_kind <> 'code_repo' then
		raise exception 'Only code-backed interfaces support runtime configuration' using errcode = '22023';
	end if;

	if v_action = 'configure' then
		if coalesce(p_clear_linked_database, false)
			and nullif(btrim(coalesce(p_linked_database_name, '')), '') is not null then
			raise exception 'Pass either linkedDatabaseName or clearLinkedDatabase, not both' using errcode = '22023';
		end if;

		v_site_id := coalesce(v_surface.site_id, public.qorpera_surface_ensure_site(v_surface.id));
		if v_site_id is null then
			raise exception 'Hosted app site could not be provisioned for surface' using errcode = '55000';
		end if;
		select * into v_site
		from public.qorpera_company_sites as site
		where site.id = v_site_id and site.profile_id = p_profile_id
		for update;
		if v_site.id is null then
			raise exception 'Hosted app site not found for surface' using errcode = 'P0002';
		end if;
		if v_site.taken_down_at is not null then
			raise exception 'SITE_TAKEN_DOWN' using errcode = '42501';
		end if;
		v_env_id := v_site.environment_id;

		if p_grant_secret_names is not null then
			select coalesce(array_agg(distinct lower(btrim(n)) order by lower(btrim(n))), '{}'::text[])
			into v_grant_names
			from unnest(p_grant_secret_names) as n
			where nullif(btrim(coalesce(n, '')), '') is not null;

			if cardinality(v_grant_names) > 32 then
				raise exception 'At most 32 secrets may be granted per call' using errcode = '22023';
			end if;
		end if;

		if p_revoke_secret_names is not null then
			select coalesce(array_agg(distinct lower(btrim(n)) order by lower(btrim(n))), '{}'::text[])
			into v_revoke_names
			from unnest(p_revoke_secret_names) as n
			where nullif(btrim(coalesce(n, '')), '') is not null;

			if cardinality(v_revoke_names) > 32 then
				raise exception 'At most 32 secrets may be revoked per call' using errcode = '22023';
			end if;
		end if;

		if cardinality(v_grant_names) > 0 and cardinality(v_revoke_names) > 0 and v_grant_names && v_revoke_names then
			raise exception 'Cannot grant and revoke the same secret in one call' using errcode = '22023';
		end if;

		if cardinality(v_grant_names) > 0 then
			foreach v_name in array v_grant_names loop
				if not public.qorpera_coding_environment_name_allowed(v_name) then
					raise exception 'Company environment secret name is not allowed: %', upper(v_name) using errcode = '22023';
				end if;
			end loop;

			foreach v_name in array v_grant_names loop
				select secret.* into v_secret
				from public.qorpera_cloud_secrets as secret
				where secret.profile_id = p_profile_id
					and secret.environment_id = v_env_id
					and secret.owner_kind = 'company'
					and secret.connector_id = 'environment'
					and secret.status = 'active'
					and lower(secret.secret_name) = v_name
				for update;
				if v_secret.id is null then
					raise exception 'Company environment secret not found in vault: %', upper(v_name) using errcode = 'P0002';
				end if;

				v_issuer_user_id := null;
				select member.user_id into v_issuer_user_id
				from public.qorpera_profile_members as member
				where member.profile_id = p_profile_id
					and member.user_id = v_secret.created_by_user_id
					and member.role in ('owner', 'admin')
				for share;

				if v_issuer_user_id is null then
					select member.user_id into v_issuer_user_id
					from public.qorpera_profile_members as member
					where member.profile_id = p_profile_id
						and member.role in ('owner', 'admin')
					order by case member.role when 'owner' then 0 else 1 end, member.created_at asc, member.user_id asc
					limit 1
					for share;
				end if;

				if v_issuer_user_id is null then
					raise exception 'No owner or administrator available to authorize app secret grant' using errcode = '42501';
				end if;

				foreach v_target_env in array array['dev', 'prod'] loop
					select app_grant.* into v_grant
					from public.qorpera_app_secret_grants as app_grant
					where app_grant.secret_id = v_secret.id
						and app_grant.site_id = v_site.id
						and app_grant.scope = 'runtime'
						and app_grant.target_env = v_target_env
						and app_grant.status = 'active';
					if v_grant.id is null then
						insert into public.qorpera_app_secret_grants (
							profile_id, environment_id, secret_id, site_id, scope, target_env, issued_by_user_id, issued_by_agent
						) values (
							v_secret.profile_id, v_secret.environment_id, v_secret.id, v_site.id,
							'runtime', v_target_env, v_issuer_user_id, true
						) returning * into v_grant;
						insert into public.qorpera_cloud_secret_audit_events (
							profile_id, environment_id, secret_id, secret_version, grant_id, event_type, actor_user_id, connector_id, operation_id
						) values (
							v_secret.profile_id, v_secret.environment_id, v_secret.id, v_secret.current_version, v_grant.id,
							'app_secret_agent_grant_issued', null, v_secret.connector_id,
							case when p_session_id is not null then 'surface_session_grant' else 'agent_grant' end
						);
						v_changed := true;
						if not (upper(v_secret.secret_name) = any(v_granted_names)) then
							v_granted_names := array_append(v_granted_names, upper(v_secret.secret_name));
						end if;
					end if;
				end loop;
			end loop;
		end if;

		if cardinality(v_revoke_names) > 0 then
			for v_revoked_row in
				select app_grant.id as grant_id, app_grant.profile_id, app_grant.environment_id,
					app_grant.secret_id, app_grant.issued_by_agent, secret.secret_name, secret.current_version, secret.connector_id
				from public.qorpera_app_secret_grants as app_grant
				join public.qorpera_cloud_secrets as secret on secret.id = app_grant.secret_id
				where app_grant.profile_id = p_profile_id
					and app_grant.site_id = v_site.id
					and app_grant.scope = 'runtime'
					and app_grant.status = 'active'
					and lower(secret.secret_name) = any(v_revoke_names)
				order by app_grant.id
				for update of app_grant
			loop
				if not v_revoked_row.issued_by_agent then
					raise exception 'Agents cannot revoke app secret grants issued by a member' using errcode = '42501';
				end if;
				update public.qorpera_app_secret_grants
				set status = 'revoked', revoked_at = statement_timestamp(), revoked_by_user_id = null
				where id = v_revoked_row.grant_id and status = 'active';
				if found then
					insert into public.qorpera_cloud_secret_audit_events (
						profile_id, environment_id, secret_id, secret_version, grant_id, event_type, actor_user_id, connector_id, operation_id
					) values (
						v_revoked_row.profile_id, v_revoked_row.environment_id, v_revoked_row.secret_id,
						v_revoked_row.current_version, v_revoked_row.grant_id, 'app_secret_agent_grant_revoked', null,
						v_revoked_row.connector_id,
						case when p_session_id is not null then 'surface_session_revoke' else 'agent_revoke' end
					);
					v_changed := true;
					if not (upper(v_revoked_row.secret_name) = any(v_revoked_names)) then
						v_revoked_names := array_append(v_revoked_names, upper(v_revoked_row.secret_name));
					end if;
				end if;
			end loop;
		end if;

		v_clean_env := coalesce(v_site.runtime_env_config, '{}'::jsonb);
		if p_runtime_env_config is not null then
			if jsonb_typeof(p_runtime_env_config) <> 'object' then
				raise exception 'App runtime configuration must be a JSON object' using errcode = '22023';
			end if;
			if pg_column_size(p_runtime_env_config) > 32768 then
				raise exception 'App runtime configuration exceeds size limit' using errcode = '22023';
			end if;
			for v_entry in select key, value from jsonb_each(p_runtime_env_config) order by key loop
				if jsonb_typeof(v_entry.value) = 'null' then
					v_clean_env := v_clean_env - v_entry.key;
					continue;
				end if;
				if v_entry.key !~ '^[A-Z][A-Z0-9_]{0,63}$'
					or not public.qorpera_coding_environment_name_allowed(lower(v_entry.key))
					or v_entry.key in ('PORT', 'NODE_ENV', 'DATABASE_URL') then
					raise exception 'Runtime environment variable name is not allowed: %', v_entry.key using errcode = '22023';
				end if;
				if jsonb_typeof(v_entry.value) <> 'string' then
					raise exception 'Runtime environment variable values must be strings or null' using errcode = '22023';
				end if;
				v_val := v_entry.value #>> '{}';
				if char_length(v_val) > 4096 or v_val ~ '[[:cntrl:]]' then
					raise exception 'Runtime environment variable value is invalid for %', v_entry.key using errcode = '22023';
				end if;
				v_clean_env := v_clean_env || jsonb_build_object(v_entry.key, v_val);
			end loop;

			select count(*) into v_env_count from jsonb_object_keys(v_clean_env);
			if v_env_count > 64 then
				raise exception 'App runtime configuration allows at most 64 variables' using errcode = '22023';
			end if;
			if pg_column_size(v_clean_env) > 32768 then
				raise exception 'App runtime configuration exceeds size limit' using errcode = '22023';
			end if;
		end if;

		v_next_db := v_site.linked_database_name;
		if coalesce(p_clear_linked_database, false) then
			v_next_db := null;
		elsif p_linked_database_name is not null then
			v_db_name := nullif(btrim(p_linked_database_name), '');
			if v_db_name is not null and (
				v_db_name !~ '^[a-z][a-z0-9_]{0,39}$'
				or v_db_name = 'qorpera'
				or v_db_name ~ '^(pg_|qorpera_)'
			) then
				raise exception 'Linked database name is invalid' using errcode = '22023';
			end if;
			v_next_db := v_db_name;
		end if;

		if v_clean_env is distinct from v_site.runtime_env_config
			or v_next_db is distinct from v_site.linked_database_name then
			update public.qorpera_company_sites
			set
				runtime_env_config = v_clean_env,
				linked_database_name = v_next_db,
				updated_at = clock_timestamp()
			where id = v_site.id
			returning * into v_site;
			v_changed := true;
		end if;

		if v_changed and coalesce(p_redeploy, true) then
			v_refresh := public.qorpera_surface_trigger_runtime_refresh(v_surface.id, null);
		end if;
	else
		if v_surface.site_id is not null then
			select * into v_site
			from public.qorpera_company_sites as site
			where site.id = v_surface.site_id and site.profile_id = p_profile_id;
		end if;
		v_env_id := coalesce(
			v_site.environment_id,
			(
				select env.id
				from public.qorpera_company_environments as env
				where env.profile_id = p_profile_id
				order by env.created_at asc, env.id asc
				limit 1
			)
		);
	end if;

	if v_site.id is not null then
		select coalesce(
			jsonb_agg(
				jsonb_build_object(
					'schema', 'qorpera.app-secret-grant/v1',
					'grantId', app_grant.id,
					'secretId', secret.id,
					'siteId', app_grant.site_id,
					'name', upper(secret.secret_name),
					'scope', app_grant.scope,
					'targetEnv', app_grant.target_env,
					'version', secret.current_version,
					'issuedByUserId', app_grant.issued_by_user_id,
					'issuedByAgent', app_grant.issued_by_agent,
					'createdAt', app_grant.created_at
				)
				order by secret.secret_name, app_grant.scope, app_grant.target_env, app_grant.id
			),
			'[]'::jsonb
		)
		into v_grants
		from public.qorpera_app_secret_grants as app_grant
		join public.qorpera_cloud_secrets as secret on secret.id = app_grant.secret_id
		join public.qorpera_profile_members as issuer
			on issuer.profile_id = app_grant.profile_id
			and issuer.user_id = app_grant.issued_by_user_id
			and issuer.role in ('owner', 'admin')
		where app_grant.profile_id = p_profile_id
			and app_grant.site_id = v_site.id
			and app_grant.status = 'active'
			and secret.connector_id = 'environment'
			and secret.owner_kind = 'company'
			and secret.status = 'active'
			and public.qorpera_coding_environment_name_allowed(secret.secret_name);
	end if;

	if v_env_id is not null then
		select coalesce(
			jsonb_agg(
				jsonb_build_object(
					'secretId', secret.id,
					'name', upper(secret.secret_name),
					'purpose', secret.purpose,
					'version', secret.current_version
				)
				order by secret.secret_name, secret.id
			),
			'[]'::jsonb
		)
		into v_available
		from public.qorpera_cloud_secrets as secret
		where secret.profile_id = p_profile_id
			and secret.environment_id = v_env_id
			and secret.owner_kind = 'company'
			and secret.connector_id = 'environment'
			and secret.status = 'active'
			and public.qorpera_coding_environment_name_allowed(secret.secret_name);
	end if;

	return jsonb_build_object(
		'schema', 'qorpera.surface-app-runtime-config/v1',
		'surfaceId', v_surface.id,
		'surfaceSlug', v_surface.slug,
		'profileId', v_surface.profile_id,
		'siteId', v_site.id,
		'slug', v_site.slug,
		'deploymentKind', v_site.deployment_kind,
		'runtimeEnvConfig', coalesce(v_site.runtime_env_config, '{}'::jsonb),
		'linkedDatabaseName', v_site.linked_database_name,
		'grants', v_grants,
		'availableSecrets', v_available,
		'changed', v_changed,
		'grantedSecrets', to_jsonb(v_granted_names),
		'revokedSecrets', to_jsonb(v_revoked_names),
		'redeployQueued', coalesce((v_refresh ->> 'redeployQueued')::boolean, false),
		'previewsRefreshed', coalesce((v_refresh ->> 'previewsRefreshed')::integer, 0)
	);
end $$;

revoke all on function public.qorpera_native_surface_configure_runtime(uuid, uuid, text, uuid, uuid, text, text[], text[], jsonb, text, boolean, boolean)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_configure_runtime(uuid, uuid, text, uuid, uuid, text, text[], text[], jsonb, text, boolean, boolean)
	to service_role;

insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_surface_configure_runtime', 'profile')
on conflict (name) do nothing;

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid in (select oid from aasg_before)
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930959000: patched function has an API owner: %', v_owner;
		end if;
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc p
	join aasg_before b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930959000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.aasg_patch(regprocedure, text[]);
drop table aasg_before;
