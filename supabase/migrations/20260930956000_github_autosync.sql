
begin;

set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_github_autosyncs') is not null then
		raise exception 'GitHub auto-sync (20260930956000) is already applied';
	end if;
	if to_regprocedure('public.qorpera_surface_apply_github_webhook_delivery(public.qorpera_event_deliveries)') is null
		or to_regprocedure('public.qorpera_authorize_github_sync_credential(uuid,text,uuid,uuid,text,jsonb)') is null
		or to_regprocedure('public.qorpera_interaction_request_valid(jsonb)') is null
		or to_regprocedure('public.qorpera_event_hook_secret_name(uuid)') is null
		or to_regprocedure('public.qorpera_broker_principal(uuid,text)') is null
		or to_regprocedure('public.qorpera_code_requests_notify_internal(uuid,uuid,text)') is null then
		raise exception 'GitHub auto-sync (20260930956000) needs the GitHub track sync (20260930938000) and signed hooks';
	end if;
end $$;

create table public.qorpera_github_autosyncs (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	environment_id uuid not null,
	owner text not null,
	name text not null,
	github_repo text not null check (github_repo ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$'),
	branch text check (branch is null or (branch ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$' and position('..' in branch) = 0)),
	state text not null check (state in ('installing', 'on', 'refused', 'removing', 'off')),
	refusal text check (refusal in ('not_repo_admin', 'org_restricted', 'needs_github', 'github_unreachable')),
	hook_id uuid references public.qorpera_event_hooks(id) on delete set null,
	github_hook_id bigint check (github_hook_id > 0),
	turned_on_by uuid references auth.users(id) on delete set null,
	answered_at timestamptz,
	last_push_at timestamptz,
	last_push_branch text,
	last_push_sha text check (last_push_sha ~ '^[0-9a-f]{40}$'),
	last_pull_request_id uuid,
	last_pull_state text check (last_pull_state in ('queued', 'pulled', 'unchanged', 'refused', 'failed')),
	last_pull_reason text check (char_length(last_pull_reason) <= 64),
	last_pull_commits integer check (last_pull_commits >= 0),
	last_pull_at timestamptz,
	pull_wanted_at timestamptz,
	job_claim uuid,
	job_claim_until timestamptz,
	job_attempts integer not null default 0 check (job_attempts >= 0),
	pings_unanswered integer not null default 0 check (pings_unanswered >= 0),
	job_not_before timestamptz,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (environment_id, owner, name),
	foreign key (environment_id, owner, name)
		references public.qorpera_code_repositories(environment_id, owner, name) on delete cascade,
	check ((state = 'refused') = (refusal is not null)),
	check ((job_claim is null) = (job_claim_until is null))
);
create index qorpera_github_autosyncs_profile on public.qorpera_github_autosyncs (profile_id);
create index qorpera_github_autosyncs_hook on public.qorpera_github_autosyncs (hook_id) where hook_id is not null;
create index qorpera_github_autosyncs_jobs on public.qorpera_github_autosyncs (profile_id, job_not_before)
	where state in ('installing', 'removing');
alter table public.qorpera_github_autosyncs enable row level security;
revoke all on public.qorpera_github_autosyncs from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare v_types text[];
begin
	select array_agg(m.value[1] order by m.ordinality) into v_types
	from pg_constraint as c
	cross join lateral regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') with ordinality as m(value, ordinality)
	where c.conrelid = 'public.qorpera_cloud_secret_audit_events'::regclass
		and c.conname = 'qorpera_cloud_secret_audit_events_event_type_check';
	if v_types is null or not ('hook_secret_made' = any(v_types)) or ('github_hook_credential_used' = any(v_types)) then
		raise exception '20260930956000: unexpected audit event types: %', v_types;
	end if;
	execute format('alter table public.qorpera_cloud_secret_audit_events
		drop constraint qorpera_cloud_secret_audit_events_event_type_check,
		add constraint qorpera_cloud_secret_audit_events_event_type_check check (event_type in (%s))',
		(select string_agg(quote_literal(t), ', ' order by o)
			from unnest(v_types || array['github_hook_credential_used']) with ordinality as u(t, o)));
end $$;

create function public.qorpera_github_autosync_connection(p_profile_id uuid, p_environment_id uuid)
returns public.qorpera_cloud_secrets
language sql stable security definer set search_path = '' as $$
	select secret from public.qorpera_cloud_secrets as secret
	where secret.profile_id = p_profile_id and secret.environment_id = p_environment_id
		and secret.owner_kind = 'company' and secret.connector_id = 'github' and secret.secret_name = 'primary'
		and secret.status = 'active'
	order by secret.updated_at desc, secret.id
	limit 1
$$;

create function public.qorpera_github_autosync_pieces(p_profile_id uuid, p_owner text, p_name text, p_github text)
returns jsonb
language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('id', surface.id, 'title', surface.title, 'icon', surface.icon)
		order by surface.created_at, surface.id), '[]'::jsonb)
	from public.qorpera_surfaces as surface
	where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo' and surface.status = 'active'
		and (lower(coalesce(surface.repository_key, '')) in (p_owner || '/' || p_name, lower(p_github))
			or (p_owner = 'surfaces' and position('/' in coalesce(surface.repository_key, '')) = 0
				and lower(surface.slug) = p_name))
$$;

create function public.qorpera_github_autosync_status_json(p_profile_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_role public.qorpera_profile_role := public.qorpera_member_role(p_profile_id);
	v_repos jsonb;
	v_connected boolean;
begin
	select coalesce(jsonb_agg(jsonb_build_object(
			'github', repo.imported_from ->> 'repository',
			'owner', repo.owner,
			'name', repo.name,
			'branch', coalesce(sync.branch, repo.imported_from ->> 'branch'),
			'state', coalesce(sync.state, 'none'),
			'refusal', sync.refusal,
			'answeredAt', sync.answered_at,
			'lastPushAt', sync.last_push_at,
			'lastPull', case when sync.last_pull_state is not null then jsonb_build_object(
				'state', sync.last_pull_state, 'commits', sync.last_pull_commits, 'at', sync.last_pull_at) end,
			'pullWaiting', sync.pull_wanted_at is not null,
			'pieces', public.qorpera_github_autosync_pieces(p_profile_id, repo.owner, repo.name,
				repo.imported_from ->> 'repository')
		) order by repo.owner, repo.name), '[]'::jsonb)
	into v_repos
	from public.qorpera_code_repositories as repo
	left join public.qorpera_github_autosyncs as sync
		on sync.environment_id = repo.environment_id and sync.owner = repo.owner and sync.name = repo.name
	where repo.profile_id = p_profile_id and repo.archived_at is null and repo.imported_from ->> 'kind' = 'github'
		and coalesce(repo.imported_from ->> 'repository', '') ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$';
	select exists (select 1 from public.qorpera_code_repositories as repo
		where repo.profile_id = p_profile_id and repo.archived_at is null and repo.imported_from ->> 'kind' = 'github'
			and (public.qorpera_github_autosync_connection(p_profile_id, repo.environment_id)).id is not null)
	into v_connected;
	return jsonb_build_object('schema', 'qorpera.github-autosync/v1',
		'canManage', coalesce(v_role::text in ('owner', 'admin'), false),
		'connected', v_connected, 'repos', v_repos);
end $$;

create function public.qorpera_github_autosync_status(p_profile_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null
		or public.qorpera_member_role(p_profile_id) is null then
		raise exception 'GitHub auto-sync unavailable' using errcode = '42501';
	end if;
	return public.qorpera_github_autosync_status_json(p_profile_id);
end $$;

create function public.qorpera_github_autosync_turn_on(p_profile_id uuid, p_github text default null)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_role public.qorpera_profile_role := public.qorpera_member_role(p_profile_id);
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null or v_role is null
		or v_role::text not in ('owner', 'admin') then
		raise exception 'Only owners and admins can turn on GitHub auto-sync' using errcode = '42501';
	end if;
	if p_github is not null and p_github !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$' then
		raise exception 'A GitHub repository is Owner/Name' using errcode = '22023';
	end if;
	if public.qorpera_company_deleting(p_profile_id) then
		raise exception 'GitHub auto-sync unavailable' using errcode = '42501';
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.github-autosync:' || p_profile_id::text, 0));
	insert into public.qorpera_github_autosyncs as sync (profile_id, environment_id, owner, name, github_repo, branch,
		state, turned_on_by)
	select repo.profile_id, repo.environment_id, repo.owner, repo.name, repo.imported_from ->> 'repository',
		case when coalesce(repo.imported_from ->> 'branch', '') ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$'
			and position('..' in repo.imported_from ->> 'branch') = 0 then repo.imported_from ->> 'branch' end,
		'installing', auth.uid()
	from public.qorpera_code_repositories as repo
	where repo.profile_id = p_profile_id and repo.archived_at is null and repo.imported_from ->> 'kind' = 'github'
		and coalesce(repo.imported_from ->> 'repository', '') ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$'
		and (p_github is null or lower(repo.imported_from ->> 'repository') = lower(p_github))
		and (public.qorpera_github_autosync_connection(p_profile_id, repo.environment_id)).id is not null
	on conflict (environment_id, owner, name) do update
	set state = 'installing', refusal = null, turned_on_by = excluded.turned_on_by, github_repo = excluded.github_repo,
		branch = excluded.branch, answered_at = null, job_attempts = 0, pings_unanswered = 0, job_not_before = null,
		updated_at = clock_timestamp()
	where sync.state in ('off', 'refused', 'removing');
	return public.qorpera_github_autosync_status_json(p_profile_id);
end $$;

create function public.qorpera_github_autosync_turn_off(p_profile_id uuid, p_github text default null)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
	v_role public.qorpera_profile_role := public.qorpera_member_role(p_profile_id);
	v_sync public.qorpera_github_autosyncs%rowtype;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null or v_role is null
		or v_role::text not in ('owner', 'admin') then
		raise exception 'Only owners and admins can turn off GitHub auto-sync' using errcode = '42501';
	end if;
	if p_github is not null and p_github !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$' then
		raise exception 'A GitHub repository is Owner/Name' using errcode = '22023';
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.github-autosync:' || p_profile_id::text, 0));
	for v_sync in
		select sync.* from public.qorpera_github_autosyncs as sync
		where sync.profile_id = p_profile_id and sync.state in ('installing', 'on', 'refused')
			and (p_github is null or lower(sync.github_repo) = lower(p_github))
		order by sync.id
		for update
	loop
		perform public.qorpera_github_autosync_drop_hook(v_sync.hook_id);
		update public.qorpera_github_autosyncs
		set state = case when github_hook_id is not null then 'removing' else 'off' end, refusal = null, hook_id = null,
			answered_at = null, pull_wanted_at = null, job_attempts = 0, pings_unanswered = 0, job_not_before = null,
			updated_at = clock_timestamp()
		where id = v_sync.id;
	end loop;
	return public.qorpera_github_autosync_status_json(p_profile_id);
end $$;

create function public.qorpera_github_autosync_drop_hook(p_hook_id uuid)
returns void
language sql volatile security definer set search_path = '' as $$
	update public.qorpera_event_hooks
	set status = 'removed', removed_at = statement_timestamp(), updated_at = statement_timestamp()
	where id = p_hook_id and status <> 'removed'
$$;

create function public.qorpera_github_autosync_authority(p_broker_authority_id uuid, p_broker_capability_sha256 text)
returns public.qorpera_cloud_secret_broker_authorities
language plpgsql volatile security definer set search_path = '' as $$
declare v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
begin
	if session_user <> 'qorpera_secret_broker' then
		raise exception 'cloud secret broker authority is required' using errcode = '42501';
	end if;
	select authority.* into v_authority from public.qorpera_cloud_secret_broker_authorities as authority
	where authority.id = p_broker_authority_id for share;
	if v_authority.id is null or v_authority.status <> 'active' or p_broker_capability_sha256 is null
		or v_authority.capability_sha256 is distinct from p_broker_capability_sha256 then
		raise exception 'cloud secret broker authority is unavailable' using errcode = '42501';
	end if;
	return v_authority;
end $$;

create function public.qorpera_github_autosync_sealed(p_secret public.qorpera_cloud_secrets,
	p_authority public.qorpera_cloud_secret_broker_authorities)
returns jsonb
language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('secretId', p_secret.id, 'secretVersion', p_secret.current_version,
		'keyId', version.key_id,
		'encryptedEnvelopeBase64', translate(encode(version.encrypted_envelope, 'base64'), E'\n', ''),
		'envelopeSha256', version.envelope_sha256)
	from public.qorpera_cloud_secret_versions as version
	where p_secret.id is not null and p_secret.broker_authority_id = p_authority.id
		and version.secret_id = p_secret.id and version.version = p_secret.current_version
		and version.broker_authority_id = p_authority.id and version.key_id = p_authority.key_id
$$;

create function public.qorpera_claim_github_autosync_jobs(
	p_broker_authority_id uuid,
	p_broker_capability_sha256 text,
	p_limit integer
)
returns jsonb
language plpgsql volatile security definer set search_path = '' set lock_timeout = '2s' as $$
declare
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_sync public.qorpera_github_autosyncs%rowtype;
	v_hook public.qorpera_event_hooks%rowtype;
	v_credential jsonb;
	v_hook_secret jsonb;
	v_url text;
	v_enabled boolean;
	v_now timestamptz := clock_timestamp();
	v_claim uuid := extensions.gen_random_uuid();
	v_jobs jsonb := '[]'::jsonb;
	v_settled integer := 0;
begin
	if p_limit is null or p_limit not between 1 and 8 then
		raise exception 'GitHub auto-sync claim is invalid' using errcode = '22023';
	end if;
	v_authority := public.qorpera_github_autosync_authority(p_broker_authority_id, p_broker_capability_sha256);
	select settings.public_url, settings.enabled into v_url, v_enabled
	from public.qorpera_event_intake_settings as settings;
	for v_sync in
		select sync.* from public.qorpera_github_autosyncs as sync
		where sync.profile_id = v_authority.profile_id and sync.state in ('installing', 'removing')
			and (sync.job_claim_until is null or sync.job_claim_until <= v_now)
			and (sync.job_not_before is null or sync.job_not_before <= v_now)
		order by sync.updated_at, sync.id
		limit p_limit * 2
		for update skip locked
	loop
		exit when jsonb_array_length(v_jobs) >= p_limit;
		if v_sync.state = 'installing' and v_sync.answered_at is null and v_sync.pings_unanswered >= 5 then
			perform public.qorpera_github_autosync_drop_hook(v_sync.hook_id);
			update public.qorpera_github_autosyncs
			set state = 'refused', refusal = 'github_unreachable', hook_id = null, job_attempts = 0, pings_unanswered = 0,
				job_not_before = null, updated_at = clock_timestamp()
			where id = v_sync.id;
			v_settled := v_settled + 1;
			continue;
		end if;
		v_credential := public.qorpera_github_autosync_sealed(
			public.qorpera_github_autosync_connection(v_sync.profile_id, v_sync.environment_id), v_authority);
		if v_credential is null then
			perform public.qorpera_github_autosync_drop_hook(v_sync.hook_id);
			update public.qorpera_github_autosyncs
			set state = case when state = 'installing' then 'refused' else 'off' end,
				refusal = case when state = 'installing' then 'needs_github' end,
				github_hook_id = case when state = 'installing' then github_hook_id end,
				hook_id = null, answered_at = null, job_claim = null, job_claim_until = null, job_attempts = 0,
				updated_at = clock_timestamp()
			where id = v_sync.id;
			v_settled := v_settled + 1;
			continue;
		end if;
		v_hook_secret := null;
		if v_sync.state = 'installing' then
			if v_url is null or v_enabled is not true then
				update public.qorpera_github_autosyncs set job_not_before = v_now + interval '10 minutes' where id = v_sync.id;
				continue;
			end if;
			select hook.* into v_hook from public.qorpera_event_hooks as hook
			where hook.id = v_sync.hook_id and hook.status <> 'removed';
			if v_hook.id is not null then
				v_hook_secret := public.qorpera_github_autosync_sealed(public.qorpera_event_hook_secret(v_hook), v_authority);
				if v_hook_secret is null then
					perform public.qorpera_github_autosync_drop_hook(v_hook.id);
					update public.qorpera_github_autosyncs set hook_id = null where id = v_sync.id;
				else
					v_hook_secret := v_hook_secret || jsonb_build_object('hookId', v_hook.id,
						'url', v_url || '/functions/v1/event-intake/' || v_hook.address);
				end if;
			end if;
		end if;
		update public.qorpera_github_autosyncs
		set job_claim = v_claim, job_claim_until = v_now + interval '60 seconds', job_attempts = job_attempts + 1
		where id = v_sync.id;
		insert into public.qorpera_cloud_secret_audit_events (profile_id, environment_id, secret_id, secret_version,
			event_type, actor_user_id, connector_id)
		values (v_sync.profile_id, v_sync.environment_id, (v_credential ->> 'secretId')::uuid,
			(v_credential ->> 'secretVersion')::bigint, 'github_hook_credential_used', v_sync.turned_on_by, 'github');
		v_jobs := v_jobs || jsonb_build_array(jsonb_build_object(
			'schema', 'qorpera.github-autosync-job/v1',
			'syncId', v_sync.id, 'claim', v_claim,
			'action', case when v_sync.state = 'installing' then 'install' else 'remove' end,
			'githubRepo', v_sync.github_repo, 'githubHookId', v_sync.github_hook_id,
			'companyId', v_sync.profile_id, 'environmentId', v_sync.environment_id, 'keyId', v_authority.key_id,
			'credential', v_credential, 'hook', v_hook_secret));
	end loop;
	return jsonb_build_object('schema', 'qorpera.github-autosync-claim/v1', 'jobs', v_jobs, 'settled', v_settled);
end $$;

create function public.qorpera_github_autosync_open_hook(
	p_broker_authority_id uuid,
	p_broker_capability_sha256 text,
	p_sync_id uuid,
	p_claim uuid,
	p_secret_id uuid,
	p_key_id text,
	p_encrypted_envelope bytea,
	p_envelope_sha256 text
)
returns jsonb
language plpgsql volatile security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_sync public.qorpera_github_autosyncs%rowtype;
	v_hook public.qorpera_event_hooks%rowtype;
	v_url text;
begin
	v_authority := public.qorpera_github_autosync_authority(p_broker_authority_id, p_broker_capability_sha256);
	if p_sync_id is null or p_claim is null or p_secret_id is null or p_key_id is distinct from v_authority.key_id
		or p_encrypted_envelope is null or octet_length(p_encrypted_envelope) not between 1 and 131072
		or p_envelope_sha256 is distinct from encode(extensions.digest(p_encrypted_envelope, 'sha256'), 'hex') then
		raise exception 'hook secret envelope is unavailable' using errcode = '42501';
	end if;
	select settings.public_url into v_url from public.qorpera_event_intake_settings as settings;
	select sync.* into v_sync from public.qorpera_github_autosyncs as sync
	where sync.id = p_sync_id and sync.profile_id = v_authority.profile_id for update;
	if v_sync.id is null or v_sync.job_claim is distinct from p_claim or v_sync.job_claim_until <= clock_timestamp()
		or v_sync.state <> 'installing' or v_url is null
		or exists (select 1 from public.qorpera_event_hooks as hook where hook.id = v_sync.hook_id and hook.status <> 'removed')
	then
		raise exception 'GitHub auto-sync job is no longer held' using errcode = '55000';
	end if;
	if exists (select 1 from public.qorpera_cloud_secrets as secret where secret.id = p_secret_id) then
		raise exception 'hook secret id is taken' using errcode = '42501';
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.event-hooks:' || v_sync.profile_id::text, 0));
	if (select count(*) from public.qorpera_event_hooks as hook
		where hook.profile_id = v_sync.profile_id and hook.status <> 'removed') >= 50 then
		raise exception 'A company has at most 50 hooks' using errcode = '54000';
	end if;
	insert into public.qorpera_event_hooks (profile_id, environment_id, name, purpose, proof, address, max_body_bytes,
		per_minute, created_by_user_id)
	values (v_sync.profile_id, v_sync.environment_id,
		'github-sync-' || left(regexp_replace(lower(v_sync.github_repo), '[^a-z0-9]+', '-', 'g'), 44) || '-'
			|| left(replace(v_sync.id::text, '-', ''), 6),
		'GitHub auto-sync of ' || v_sync.github_repo, 'github',
		translate(rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='), '+/', '-_'), 262144, 120,
		v_sync.turned_on_by)
	returning * into v_hook;
	insert into public.qorpera_cloud_secrets (id, profile_id, environment_id, broker_authority_id, owner_kind,
		owner_user_id, connector_id, secret_name, purpose, current_version, created_by_user_id)
	values (p_secret_id, v_sync.profile_id, v_sync.environment_id, v_authority.id, 'company', null, 'event_hook',
		public.qorpera_event_hook_secret_name(v_hook.id), v_hook.purpose, 1, v_sync.turned_on_by);
	insert into public.qorpera_cloud_secret_versions (secret_id, version, broker_authority_id, key_id,
		encrypted_envelope, envelope_sha256, created_by_user_id)
	values (p_secret_id, 1, v_authority.id, p_key_id, p_encrypted_envelope, p_envelope_sha256, v_sync.turned_on_by);
	insert into public.qorpera_cloud_secret_audit_events (profile_id, environment_id, secret_id, secret_version,
		event_type, actor_user_id, connector_id)
	values (v_sync.profile_id, v_sync.environment_id, p_secret_id, 1, 'hook_secret_made', v_sync.turned_on_by,
		'event_hook');
	update public.qorpera_github_autosyncs set hook_id = v_hook.id, updated_at = clock_timestamp() where id = v_sync.id;
	return jsonb_build_object('schema', 'qorpera.github-autosync-hook/v1', 'hookId', v_hook.id,
		'url', v_url || '/functions/v1/event-intake/' || v_hook.address);
end $$;

create function public.qorpera_finish_github_autosync_job(
	p_broker_authority_id uuid,
	p_broker_capability_sha256 text,
	p_sync_id uuid,
	p_claim uuid,
	p_outcome text,
	p_github_hook_id bigint,
	p_refusal text
)
returns jsonb
language plpgsql volatile security definer set search_path = '' set lock_timeout = '2s' as $$
declare
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_sync public.qorpera_github_autosyncs%rowtype;
begin
	if p_sync_id is null or p_claim is null or p_outcome is null
		or p_outcome not in ('installed', 'removed', 'refused', 'retry')
		or (p_outcome = 'installed') <> (p_github_hook_id is not null) or p_github_hook_id <= 0
		or (p_outcome = 'refused') <> (p_refusal is not null)
		or p_refusal not in ('not_repo_admin', 'org_restricted', 'needs_github') then
		raise exception 'GitHub auto-sync answer is invalid' using errcode = '22023';
	end if;
	v_authority := public.qorpera_github_autosync_authority(p_broker_authority_id, p_broker_capability_sha256);
	select sync.* into v_sync from public.qorpera_github_autosyncs as sync
	where sync.id = p_sync_id and sync.profile_id = v_authority.profile_id for update;
	if v_sync.id is null or v_sync.job_claim is distinct from p_claim then
		return jsonb_build_object('outcome', 'stale');
	end if;
	if p_outcome = 'retry' and v_sync.job_attempts < 10 then
		update public.qorpera_github_autosyncs
		set job_claim = null, job_claim_until = null,
			job_not_before = clock_timestamp() + least(interval '1 minute' * power(2, v_sync.job_attempts - 1), interval '1 hour')
		where id = v_sync.id;
		return jsonb_build_object('outcome', 'retry');
	end if;
	if p_outcome = 'installed' and v_sync.state = 'installing' and v_sync.answered_at is null then
		update public.qorpera_github_autosyncs
		set github_hook_id = p_github_hook_id, job_claim = null, job_claim_until = null, job_attempts = 0,
			pings_unanswered = pings_unanswered + 1,
			job_not_before = clock_timestamp()
				+ least(interval '1 minute' * power(2, v_sync.pings_unanswered), interval '1 hour'),
			updated_at = clock_timestamp()
		where id = v_sync.id;
		return jsonb_build_object('outcome', 'installed');
	elsif p_outcome = 'installed' then
		update public.qorpera_github_autosyncs
		set github_hook_id = p_github_hook_id,
			state = case when state = 'installing' then 'on' when state in ('off', 'removing') then 'removing' else state end
		where id = v_sync.id;
	elsif p_outcome = 'removed' then
		update public.qorpera_github_autosyncs
		set github_hook_id = null, state = case when state = 'removing' then 'off' else state end
		where id = v_sync.id;
	elsif v_sync.state = 'installing' then
		perform public.qorpera_github_autosync_drop_hook(v_sync.hook_id);
		update public.qorpera_github_autosyncs
		set state = 'refused', refusal = coalesce(p_refusal, 'github_unreachable'), hook_id = null, answered_at = null
		where id = v_sync.id;
	elsif v_sync.state = 'removing' then
		update public.qorpera_github_autosyncs set state = 'off', github_hook_id = null where id = v_sync.id;
	end if;
	update public.qorpera_github_autosyncs
	set job_claim = null, job_claim_until = null, job_attempts = 0, job_not_before = null, updated_at = clock_timestamp()
	where id = v_sync.id;
	return jsonb_build_object('outcome', p_outcome);
end $$;

create function public.qorpera_broker_principal_github_autosync_due(p_principal_id uuid, p_capability_sha256 text)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_principal public.qorpera_cloud_secret_broker_principals%rowtype;
	v_due jsonb;
begin
	v_principal := public.qorpera_broker_principal(p_principal_id, p_capability_sha256);
	select coalesce(jsonb_agg(due.profile_id order by due.profile_id), '[]'::jsonb) into v_due
	from (
		select distinct sync.profile_id
		from public.qorpera_github_autosyncs as sync
		join public.qorpera_cloud_secret_broker_authorities as authority
			on authority.profile_id = sync.profile_id and authority.principal_id = v_principal.id
				and authority.status = 'active'
		where sync.state in ('installing', 'removing')
			and (sync.job_claim_until is null or sync.job_claim_until <= clock_timestamp())
			and (sync.job_not_before is null or sync.job_not_before <= clock_timestamp())
		limit 1000
	) as due;
	return jsonb_build_object('schema', 'qorpera.broker-principal-github-autosync/v1', 'companyIds', v_due);
end $$;

create function public.qorpera_github_autosync_queue_pull(p_sync_id uuid, p_branch text)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
	v_sync public.qorpera_github_autosyncs%rowtype;
	v_repo public.qorpera_code_repositories%rowtype;
	v_reason text;
	v_id uuid;
begin
	select * into v_sync from public.qorpera_github_autosyncs where id = p_sync_id;
	if v_sync.id is null or v_sync.state <> 'on' then return 'ignored'; end if;
	select * into v_repo from public.qorpera_code_repositories as repo
	where repo.environment_id = v_sync.environment_id and repo.owner = v_sync.owner and repo.name = v_sync.name;
	v_reason := case
		when coalesce(p_branch, '') !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$' or position('..' in p_branch) > 0 then 'bad_branch'
		when v_repo.environment_id is null or v_repo.archived_at is not null
			or coalesce(v_repo.imported_from ->> 'kind', '') <> 'github'
			or lower(coalesce(v_repo.imported_from ->> 'repository', '')) <> lower(v_sync.github_repo) then 'not_linked'
		when (public.qorpera_github_autosync_connection(v_sync.profile_id, v_sync.environment_id)).id is null
			then 'no_github_connection'
		when v_sync.turned_on_by is null or public.qorpera_company_deleting(v_sync.profile_id) or not exists (
			select 1 from public.qorpera_profile_members as member
			where member.profile_id = v_sync.profile_id and member.user_id = v_sync.turned_on_by
				and member.role::text in ('owner', 'admin')) then 'no_member'
		when not exists (select 1 from public.qorpera_coding_executors as executor
			where executor.environment_id = v_sync.environment_id and executor.enabled) then 'no_executor'
	end;
	if v_reason is null and exists (
		select 1 from public.qorpera_code_requests as request
		where request.environment_id = v_repo.environment_id and request.owner = v_repo.owner
			and request.name = v_repo.name and request.state in ('queued', 'running')
			and ((request.kind = 'undo' and coalesce((request.input ->> 'dryRun')::boolean, false) = false)
				or request.kind = 'restore'
				or (request.kind = 'github_sync' and request.input ->> 'op' = 'pull'))
	) then
		update public.qorpera_github_autosyncs
		set pull_wanted_at = coalesce(pull_wanted_at, clock_timestamp()), updated_at = clock_timestamp()
		where id = v_sync.id;
		return 'wanted';
	end if;
	if v_reason is not null then
		update public.qorpera_github_autosyncs
		set last_pull_request_id = null, last_pull_state = 'refused', last_pull_reason = v_reason,
			last_pull_commits = null, last_pull_at = clock_timestamp(), pull_wanted_at = null,
			updated_at = clock_timestamp()
		where id = v_sync.id;
		return 'refused';
	end if;
	insert into public.qorpera_code_requests (environment_id, owner, name, profile_id, kind, input, by_kind, by_user_id)
	values (v_repo.environment_id, v_repo.owner, v_repo.name, v_repo.profile_id, 'github_sync',
		jsonb_build_object('op', 'pull', 'githubRepo', v_sync.github_repo, 'remoteBranch', p_branch),
		'member', v_sync.turned_on_by)
	returning id into v_id;
	perform public.qorpera_code_requests_notify_internal(v_repo.environment_id, v_id, 'github_sync');
	update public.qorpera_github_autosyncs
	set last_pull_request_id = v_id, last_pull_state = 'queued', last_pull_reason = null, last_pull_commits = null,
		last_pull_at = clock_timestamp(), pull_wanted_at = null, updated_at = clock_timestamp()
	where id = v_sync.id;
	return 'queued';
end $$;

create function public.qorpera_github_autosync_apply_delivery(p_delivery public.qorpera_event_deliveries)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
	v_found public.qorpera_github_autosyncs%rowtype;
	v_sync public.qorpera_github_autosyncs%rowtype;
	v_payload jsonb;
	v_event text := lower(coalesce(p_delivery.event_type, ''));
	v_ref text;
	v_branch text;
	v_after text;
begin
	if p_delivery.status <> 'verified' or p_delivery.body is null or v_event not in ('ping', 'push') then
		return 'ignored';
	end if;
	select * into v_found from public.qorpera_github_autosyncs where hook_id = p_delivery.hook_id;
	if v_found.id is null then return 'ignored'; end if;
	begin
		v_payload := convert_from(p_delivery.body, 'utf8')::jsonb;
	exception when others then
		return 'ignored';
	end;
	if jsonb_typeof(v_payload) <> 'object'
		or lower(coalesce(v_payload #>> '{repository,full_name}', '')) <> lower(v_found.github_repo) then
		return 'ignored';
	end if;
	perform 1 from public.qorpera_code_repositories as repo
	where repo.environment_id = v_found.environment_id and repo.owner = v_found.owner and repo.name = v_found.name
	for update;
	select * into v_sync from public.qorpera_github_autosyncs where id = v_found.id and hook_id = p_delivery.hook_id
	for update;
	if v_sync.id is null then return 'ignored'; end if;
	if v_event = 'ping' then
		update public.qorpera_github_autosyncs
		set answered_at = clock_timestamp(), state = case when state = 'installing' then 'on' else state end,
			job_attempts = case when state = 'installing' then 0 else job_attempts end,
			pings_unanswered = 0,
			job_not_before = case when state = 'installing' then null else job_not_before end,
			github_hook_id = coalesce(github_hook_id, case when coalesce(v_payload ->> 'hook_id', '') ~ '^[1-9][0-9]{0,17}$'
				then (v_payload ->> 'hook_id')::bigint end),
			updated_at = clock_timestamp()
		where id = v_sync.id;
		return 'answered';
	end if;
	v_ref := coalesce(v_payload ->> 'ref', '');
	if left(v_ref, 11) <> 'refs/heads/' or coalesce(v_payload ->> 'deleted', 'false') = 'true' then
		return 'ignored';
	end if;
	v_branch := substring(v_ref from 12);
	if v_branch is distinct from coalesce(v_sync.branch, v_payload #>> '{repository,default_branch}') then
		return 'ignored';
	end if;
	v_after := case when coalesce(v_payload ->> 'after', '') ~ '^[0-9a-f]{40}$' then v_payload ->> 'after' end;
	update public.qorpera_github_autosyncs
	set last_push_at = clock_timestamp(), last_push_branch = v_branch, last_push_sha = v_after,
		updated_at = clock_timestamp()
	where id = v_sync.id;
	return public.qorpera_github_autosync_queue_pull(v_sync.id, v_branch);
end $$;

create function public.qorpera_github_autosync_from_delivery()
returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_github_autosync_apply_delivery(new);
	return null;
exception when others then
	return null;
end $$;

create trigger qorpera_github_autosync_from_delivery
	after update of status on public.qorpera_event_deliveries
	for each row when (new.status = 'verified' and old.status is distinct from 'verified')
	execute function public.qorpera_github_autosync_from_delivery();

create function public.qorpera_github_autosync_after_request()
returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_sync public.qorpera_github_autosyncs%rowtype;
begin
	perform 1 from public.qorpera_code_repositories as repo
	where repo.environment_id = new.environment_id and repo.owner = new.owner and repo.name = new.name for update;
	select * into v_sync from public.qorpera_github_autosyncs as sync
	where sync.environment_id = new.environment_id and sync.owner = new.owner and sync.name = new.name for update;
	if v_sync.id is null then return null; end if;
	if v_sync.last_pull_request_id = new.id then
		update public.qorpera_github_autosyncs
		set last_pull_state = case
				when new.state = 'done' and new.outcome ->> 'mode' = 'unchanged' then 'unchanged'
				when new.state = 'done' then 'pulled'
				when new.state = 'refused' then 'refused'
				else 'failed' end,
			last_pull_reason = case when new.state <> 'done' then left(coalesce(new.outcome ->> 'code', new.state), 64) end,
			last_pull_commits = case when new.state = 'done' and coalesce(new.outcome ->> 'commitsPulled', '') ~ '^[0-9]{1,9}$'
				then (new.outcome ->> 'commitsPulled')::integer end,
			last_pull_at = clock_timestamp(), updated_at = clock_timestamp()
		where id = v_sync.id;
	end if;
	if v_sync.pull_wanted_at is not null and v_sync.state = 'on' and v_sync.last_push_branch is not null then
		perform public.qorpera_github_autosync_queue_pull(v_sync.id, v_sync.last_push_branch);
	end if;
	return null;
exception when others then
	return null;
end $$;

create trigger qorpera_github_autosync_after_request
	after update of state on public.qorpera_code_requests
	for each row when (new.state in ('done', 'refused', 'failed', 'expired') and old.state in ('queued', 'running')
		and new.kind in ('github_sync', 'undo', 'restore'))
	execute function public.qorpera_github_autosync_after_request();

do $$
declare
	v_definition text := pg_get_functiondef('public.qorpera_interaction_request_valid(jsonb)'::regprocedure);
	v_anchor constant text := E'\telsif v_surface = ''credential'' then\n';
begin
	if (length(v_definition) - length(replace(v_definition, v_anchor, ''))) / length(v_anchor) <> 1 then
		raise exception '20260930956000: the interaction validator differs';
	end if;
	execute replace(v_definition, v_anchor,
		E'\telsif v_surface = ''github_autosync'' then\n'
		|| E'\t\treturn v_payload - ''note'' = ''{}''::jsonb\n'
		|| E'\t\t\tand (not v_payload ? ''note'' or public.qorpera_interaction_text_valid(v_payload -> ''note'', 1, 200));\n'
		|| v_anchor);
end $$;

revoke all on function
	public.qorpera_github_autosync_connection(uuid, uuid),
	public.qorpera_github_autosync_pieces(uuid, text, text, text),
	public.qorpera_github_autosync_status_json(uuid),
	public.qorpera_github_autosync_status(uuid),
	public.qorpera_github_autosync_turn_on(uuid, text),
	public.qorpera_github_autosync_turn_off(uuid, text),
	public.qorpera_github_autosync_drop_hook(uuid),
	public.qorpera_github_autosync_authority(uuid, text),
	public.qorpera_github_autosync_sealed(public.qorpera_cloud_secrets, public.qorpera_cloud_secret_broker_authorities),
	public.qorpera_claim_github_autosync_jobs(uuid, text, integer),
	public.qorpera_github_autosync_open_hook(uuid, text, uuid, uuid, uuid, text, bytea, text),
	public.qorpera_finish_github_autosync_job(uuid, text, uuid, uuid, text, bigint, text),
	public.qorpera_broker_principal_github_autosync_due(uuid, text),
	public.qorpera_github_autosync_queue_pull(uuid, text),
	public.qorpera_github_autosync_apply_delivery(public.qorpera_event_deliveries),
	public.qorpera_github_autosync_from_delivery(),
	public.qorpera_github_autosync_after_request()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

grant execute on function
	public.qorpera_github_autosync_status(uuid),
	public.qorpera_github_autosync_turn_on(uuid, text),
	public.qorpera_github_autosync_turn_off(uuid, text)
	to authenticated;

grant execute on function
	public.qorpera_claim_github_autosync_jobs(uuid, text, integer),
	public.qorpera_github_autosync_open_hook(uuid, text, uuid, uuid, uuid, text, bytea, text),
	public.qorpera_finish_github_autosync_job(uuid, text, uuid, uuid, text, bigint, text),
	public.qorpera_broker_principal_github_autosync_due(uuid, text)
	to qorpera_secret_broker;

commit;
