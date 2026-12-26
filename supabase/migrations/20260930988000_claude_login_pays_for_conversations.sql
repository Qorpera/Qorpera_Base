set local lock_timeout = '3s';

create table public.qorpera_claude_login_links (
	credential_capsule_id uuid primary key references public.qorpera_native_credential_capsules(id) on delete cascade,
	connection_id uuid not null unique references public.qorpera_provider_connections(id) on delete cascade,
	login_id uuid not null references public.qorpera_claude_logins(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	compute_identity_id uuid not null references public.qorpera_member_compute_identities(id) on delete cascade,
	owner_user_id uuid not null,
	created_at timestamptz not null default statement_timestamp(),
	unique (profile_id, login_id)
);
create index qorpera_claude_login_links_login on public.qorpera_claude_login_links(login_id);
create index qorpera_claude_login_links_identity on public.qorpera_claude_login_links(compute_identity_id);
alter table public.qorpera_claude_login_links enable row level security;
revoke all on public.qorpera_claude_login_links from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_session_models add column claude_engine boolean not null default false;

create function public.qorpera_active_bundle_claude_engine()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select bundle.manifest_head #>> '{modelPolicy,claudeEngine}' = 'conversation'
		from public.qorpera_active_runtime_bundle active
		join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id
		where active.singleton), false)
$$;

create function public.qorpera_native_harness_for(p_provider text)
returns text language sql immutable security definer set search_path = '' as $$
	select case p_provider when 'anthropic' then 'claude-code' else 'codex-cli' end
$$;

create function public.qorpera_connection_claude_login(p_connection_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select link.login_id from public.qorpera_claude_login_links as link where link.connection_id = p_connection_id
$$;

create function public.qorpera_binding_claude_login(p_binding_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select public.qorpera_connection_claude_login(public.qorpera_sponsor_binding_connection(p_binding_id))
$$;

create function public.qorpera_run_binding_id(p_binding jsonb, p_key text)
returns uuid language sql immutable security definer set search_path = '' as $$
	select case when p_binding ->> p_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
		then (p_binding ->> p_key)::uuid end
$$;

create function public.qorpera_sponsor_version_keeps_claude_login()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_execution_sponsor_versions as other
		where other.binding_id = new.binding_id and other.provider_connection_id <> new.provider_connection_id
			and (public.qorpera_connection_claude_login(other.provider_connection_id) is not null
				or public.qorpera_connection_claude_login(new.provider_connection_id) is not null)) then
		raise exception 'A payer on a Claude login stays on it' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_sponsor_version_keeps_claude_login before insert on public.qorpera_execution_sponsor_versions
	for each row execute function public.qorpera_sponsor_version_keeps_claude_login();

create function public.qorpera_claude_payer_stands(p_connection_id uuid, p_profile_id uuid, p_requester uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_login_links as link
		join public.qorpera_claude_logins as login on login.id = link.login_id
		where link.connection_id = p_connection_id and link.profile_id = p_profile_id
			and link.owner_user_id = p_requester and login.owner_user_id = p_requester and login.status = 'active'
			and login.principal_id = public.qorpera_company_account_vault(p_profile_id)
			and public.qorpera_claude_sign_in_open(p_profile_id, p_requester)
			and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
				and member.user_id = p_requester and member.role in ('owner', 'admin', 'contributor')))
$$;

create function public.qorpera_session_wants_claude(p_session_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_session_models as choice where choice.session_id = p_session_id
		and choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5')
		and (choice.claude_engine or public.qorpera_active_bundle_claude_engine()))
$$;

create function public.qorpera_session_model_claude_engine()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if coalesce(new.model_id not in ('claude-fable-5-2', 'claude-opus-5-5'), true) then
		new.claude_engine := false;
	end if;
	return new;
end $$;
create trigger qorpera_session_model_claude_engine before insert or update of model_id on public.qorpera_session_models
	for each row execute function public.qorpera_session_model_claude_engine();

create function public.qorpera_link_member_claude_login(p_profile_id uuid, p_user_id uuid, p_login_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_policy public.qorpera_provider_execution_policies%rowtype;
	v_login public.qorpera_claude_logins%rowtype;
	v_identity public.qorpera_member_compute_identities%rowtype;
	v_capsule_id uuid := extensions.gen_random_uuid();
	v_connection_id uuid;
	v_binding_id uuid;
begin
	if not public.qorpera_active_bundle_claude_engine() or not public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
		or not exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
			and member.user_id = p_user_id and member.role in ('owner', 'admin', 'contributor')) then
		return;
	end if;
	select policy.* into v_policy from public.qorpera_provider_execution_policies as policy
	where policy.provider = 'anthropic' and policy.authentication_mode = 'native_subscription'
		and policy.native_harness = 'claude-code' and policy.implementation_status = 'supported'
		and policy.enablement_status = 'enabled';
	if not found then return; end if;
	if exists (select 1 from public.qorpera_claude_login_links as link
		where link.profile_id = p_profile_id and link.login_id = p_login_id) then
		return;
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_login_link:' || p_profile_id::text || ':'
		|| p_login_id::text, 0));
	if exists (select 1 from public.qorpera_claude_login_links as link
		where link.profile_id = p_profile_id and link.login_id = p_login_id) then
		return;
	end if;
	select login.* into v_login from public.qorpera_claude_logins as login
	where login.id = p_login_id and login.owner_user_id = p_user_id and login.status = 'active'
		and login.principal_id = public.qorpera_company_account_vault(p_profile_id)
	for share;
	if not found then return; end if;
	insert into public.qorpera_member_compute_identities (
		profile_id, ownership_kind, owner_user_id, client_identity_id, display_name, policy
	) values (
		p_profile_id, 'member', p_user_id, extensions.gen_random_uuid(), 'My model account',
		'{"credentialExport":false,"operatorBlindnessClaimed":false}'::jsonb
	)
	on conflict (profile_id, owner_user_id) where ownership_kind = 'member' do nothing;
	select identity.* into v_identity from public.qorpera_member_compute_identities as identity
	where identity.profile_id = p_profile_id and identity.ownership_kind = 'member' and identity.owner_user_id = p_user_id;
	if v_identity.id is null or v_identity.status <> 'active' then return; end if;
	insert into public.qorpera_native_credential_capsules (
		id, profile_id, compute_identity_id, ownership_kind, owner_user_id, owner_scope_key,
		provider, native_harness, encrypted_capsule_reference, attestation_policy_sha256, created_by_user_id
	) values (
		v_capsule_id, p_profile_id, v_identity.id, 'member', p_user_id, null, 'anthropic', 'claude-code',
		'claude-login/' || v_login.id::text, encode(extensions.digest('qorpera.model-login-vault/v1', 'sha256'), 'hex'),
		p_user_id
	);
	insert into public.qorpera_provider_connections (profile_id, client_connection_id, owner_user_id, provider,
		created_by_user_id)
	values (p_profile_id, extensions.gen_random_uuid(), p_user_id, 'anthropic', p_user_id)
	returning id into v_connection_id;
	insert into public.qorpera_claude_login_links (credential_capsule_id, connection_id, login_id, profile_id,
		compute_identity_id, owner_user_id)
	values (v_capsule_id, v_connection_id, v_login.id, p_profile_id, v_identity.id, p_user_id);
	insert into public.qorpera_provider_connection_versions (
		connection_id, version, authentication_mode, native_harness, secret_reference,
		provider_account_reference, provider_account_email, billing_source, consent_version, consented_by_user_id,
		allow_autonomous, commercial_approval_reference, quota_policy, created_by_user_id,
		credential_capsule_id, authorization_state, max_native_concurrency
	) values (
		v_connection_id, 1, 'native_subscription', 'claude-code', null,
		v_login.provider_account_reference, v_login.provider_account_email, 'personal_subscription',
		'qorpera-native-provider-autonomous-consent/v1', p_user_id, true, v_policy.commercial_reference,
		jsonb_build_object('monthly_microusd', 1, 'reservation_microusd', 1, 'max_calls_per_run', 128,
			'max_input_tokens_per_run', 100000000, 'max_output_tokens_per_run', 100000000,
			'max_concurrent_runs', v_policy.max_native_concurrency),
		p_user_id, v_capsule_id, 'active', v_policy.max_native_concurrency
	);
	insert into public.qorpera_execution_sponsor_bindings (profile_id, client_binding_id, created_by_user_id)
	values (p_profile_id, extensions.gen_random_uuid(), p_user_id)
	returning id into v_binding_id;
	insert into public.qorpera_execution_sponsor_versions (binding_id, version, sponsor_kind, provider_connection_id,
		provider_connection_version, allow_autonomous, created_by_user_id)
	values (v_binding_id, 1, 'member_connection', v_connection_id, 1, true, p_user_id);
end $$;

create function public.qorpera_member_claude_payer(p_profile_id uuid, p_user_id uuid)
returns table(binding_id uuid, version bigint) language plpgsql volatile security definer set search_path = '' as $$
declare v_login uuid;
begin
	if not public.qorpera_active_bundle_claude_engine() then return; end if;
	select login.id into v_login from public.qorpera_claude_logins as login
	where login.owner_user_id = p_user_id and login.status = 'active' and login.in_use;
	if v_login is null then return; end if;
	perform public.qorpera_link_member_claude_login(p_profile_id, p_user_id, v_login);
	return query
	select binding.id, sponsor.version
	from public.qorpera_claude_login_links as link
	join public.qorpera_provider_connections as connection on connection.id = link.connection_id
		and connection.status = 'active'
	join public.qorpera_provider_connection_versions as login_version on login_version.connection_id = connection.id
		and login_version.authorization_state = 'active' and login_version.allow_autonomous
		and not exists (select 1 from public.qorpera_provider_connection_versions as newer
			where newer.connection_id = connection.id and newer.version > login_version.version)
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = connection.id
		and sponsor.provider_connection_version = login_version.version
		and sponsor.sponsor_kind = 'member_connection' and sponsor.allow_autonomous
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		and binding.profile_id = p_profile_id and binding.created_by_user_id = p_user_id and binding.status = 'active'
	where link.profile_id = p_profile_id and link.login_id = v_login
		and public.qorpera_claude_payer_stands(connection.id, p_profile_id, p_user_id)
		and not exists (select 1 from public.qorpera_execution_sponsor_versions as newer
			where newer.binding_id = binding.id and newer.version > sponsor.version)
	order by sponsor.created_at, binding.id
	limit 1;
end $$;

create function public.qorpera_conversation_payer(p_session_id uuid, p_user_id uuid, p_binding_id uuid, p_version bigint)
returns table(binding_id uuid, version bigint) language plpgsql volatile security definer set search_path = '' as $$
declare v_profile uuid;
begin
	binding_id := p_binding_id;
	version := p_version;
	if p_user_id is null or not public.qorpera_can_write_session(p_session_id)
		or not public.qorpera_session_wants_claude(p_session_id) then
		return next;
		return;
	end if;
	select session.profile_id into v_profile from public.qorpera_shared_sessions as session where session.id = p_session_id;
	select payer.binding_id, payer.version into binding_id, version
	from public.qorpera_member_claude_payer(v_profile, p_user_id) as payer;
	if binding_id is null then
		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC04', 'message',
			'Claude is not available to you in this conversation right now. Choose another model, or sign in to Claude in Settings.',
			'details', null, 'hint', null)::text, detail = '{"status":409,"headers":{}}';
	end if;
	update public.qorpera_session_models set claude_engine = true where session_id = p_session_id and not claude_engine;
	return next;
end $$;

create function public.qorpera_assert_conversation_payer(p_session_id uuid, p_binding_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	if public.qorpera_session_wants_claude(p_session_id)
		is distinct from (public.qorpera_binding_claude_login(p_binding_id) is not null) then
		raise exception 'The conversation''s model decides who pays for it' using errcode = '42501';
	end if;
end $$;

create function public.qorpera_turn_request_payer_follows_model()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if tg_op = 'INSERT' then
		if new.sponsor_binding_id is not null and not exists (select 1 from public.qorpera_session_turn_requests as retried
			where retried.id = new.retry_of_request_id and retried.session_id = new.session_id
				and retried.sponsor_binding_id = new.sponsor_binding_id) then
			perform public.qorpera_assert_conversation_payer(new.session_id, new.sponsor_binding_id);
		end if;
		if public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null then
			update public.qorpera_session_models set claude_engine = true
			where session_id = new.session_id and not claude_engine;
		end if;
	elsif new.sponsor_binding_id is distinct from old.sponsor_binding_id
		and (public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null
			or public.qorpera_binding_claude_login(old.sponsor_binding_id) is not null) then
		raise exception 'Work on a Claude login stays on it' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_turn_request_payer_follows_model
	before insert or update of sponsor_binding_id on public.qorpera_session_turn_requests
	for each row execute function public.qorpera_turn_request_payer_follows_model();

create function public.qorpera_claude_run_admitted(p_run public.qorpera_execution_runs, p_connection_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_active_bundle_claude_engine()
		and p_run.gemini_model is null and p_run.job_type = 'agent_turn'
		and public.qorpera_claude_payer_stands(p_connection_id, p_run.profile_id,
			coalesce(p_run.requested_by_user_id, p_run.created_by_user_id))
		and case p_run.source_kind
			when 'session_turn' then exists (select 1 from public.qorpera_session_turn_requests as request
				where request.id = p_run.source_id and request.sponsor_binding_id = p_run.sponsor_binding_id)
			when 'room_delivery' then exists (select 1 from public.qorpera_wake_occurrences as wake
				where wake.id = p_run.source_id and wake.wake_kind = 'room'
					and wake.sponsor_binding_id = p_run.sponsor_binding_id)
			when 'wake' then exists (select 1 from public.qorpera_wake_occurrences as wake
				join public.qorpera_execution_runs as parent on parent.id = wake.parent_run_id
				where wake.id = p_run.source_id and wake.wake_kind = 'agent'
					and wake.source_kind in ('coworker', 'office-activation', 'worker-dispatch', 'worker-completion',
						'machine-event', 'machine-checkin')
					and wake.sponsor_binding_id = p_run.sponsor_binding_id
					and parent.requested_by_user_id = p_run.requested_by_user_id
					and public.qorpera_sponsor_binding_connection(parent.sponsor_binding_id) = p_connection_id)
			else false end
$$;

create or replace function public.qorpera_execution_run_payer_serves_requester()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_connection uuid; v_claude uuid;
begin
	if not public.qorpera_sponsor_serves_requester(new.profile_id, new.sponsor_binding_id, new.sponsor_version,
		coalesce(new.requested_by_user_id, new.created_by_user_id)) then
		raise exception 'A member''s model account pays only for work that member started' using errcode = '42501';
	end if;
	select sponsor.provider_connection_id into v_connection from public.qorpera_execution_sponsor_versions as sponsor
	where sponsor.binding_id = new.sponsor_binding_id and sponsor.version = new.sponsor_version;
	v_claude := public.qorpera_connection_claude_login(v_connection);
	if tg_op = 'INSERT' then
		if v_claude is not null and not public.qorpera_claude_run_admitted(new, v_connection) then
			raise exception 'Claude is not available for this work' using errcode = '42501';
		end if;
	elsif new.sponsor_binding_id is distinct from old.sponsor_binding_id
		and (v_claude is not null or public.qorpera_binding_claude_login(old.sponsor_binding_id) is not null) then
		raise exception 'Work on a Claude login stays on it' using errcode = '42501';
	end if;
	return new;
end $$;

create function public.qorpera_claude_run_model(p_run public.qorpera_execution_runs)
returns text language sql stable security definer set search_path = '' as $$
	select coalesce(case when p_run.source_kind = 'wake' then (select parent.model_id
			from public.qorpera_wake_occurrences as wake
			join public.qorpera_execution_runs as parent on parent.id = wake.parent_run_id
			where wake.id = p_run.source_id and parent.model_provider = 'anthropic'
				and parent.model_id in ('claude-fable-5-2', 'claude-opus-5-5'))
		else (select choice.model_id from public.qorpera_session_models as choice
			where choice.session_id = p_run.session_id
				and choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5')) end, 'claude-opus-5-5')
$$;

create function public.qorpera_claude_login_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_provider_connections set status = 'revoked'
	where id in (select link.connection_id from public.qorpera_claude_login_links as link where link.login_id = new.id)
		and status <> 'revoked';
	update public.qorpera_native_credential_capsules
	set status = 'revoked', revoked_at = coalesce(revoked_at, statement_timestamp())
	where id in (select link.credential_capsule_id from public.qorpera_claude_login_links as link where link.login_id = new.id)
		and status <> 'revoked';
	update public.qorpera_provider_connection_versions set authorization_state = 'revoked'
	where connection_id in (select link.connection_id from public.qorpera_claude_login_links as link where link.login_id = new.id)
		and authorization_state <> 'revoked';
	update public.qorpera_native_provider_connection_leases set status = 'revoked', released_at = statement_timestamp()
	where provider_connection_id in (select link.connection_id from public.qorpera_claude_login_links as link
		where link.login_id = new.id) and status = 'active';
	return null;
end $$;
create trigger qorpera_claude_login_ended after update of status on public.qorpera_claude_logins
	for each row when (old.status = 'active' and new.status = 'revoked')
	execute function public.qorpera_claude_login_ended();

create function public.qorpera_claude_run_holds(p_owner_user_id uuid, p_login_id uuid default null,
	p_exclude_worker_id uuid default null)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer
	from public.qorpera_claude_login_links as link
	join public.qorpera_execution_sponsor_reservations as reservation
		on reservation.provider_connection_id = link.connection_id and reservation.status = 'reserved'
	where link.owner_user_id = p_owner_user_id and (p_login_id is null or link.login_id = p_login_id)
		and not exists (select 1 from public.qorpera_wake_occurrences as wake
			join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
			where wake.run_id = reservation.run_id and wake.source_kind = 'worker-dispatch'
				and (worker.id = p_exclude_worker_id or exists (select 1 from public.qorpera_claude_worker_leases as lease
					where lease.owner_user_id = p_owner_user_id and lease.worker_id = worker.id
						and public.qorpera_claude_worker_lease_live(lease))))
$$;

create function public.qorpera_claude_background_cap(p_owner_user_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select owner_cap.cap - case when public.qorpera_active_bundle_claude_engine() then least(4, owner_cap.cap / 4) else 0 end
	from (select public.qorpera_claude_worker_run_cap(p_owner_user_id) as cap) as owner_cap
$$;

create function public.qorpera_claude_run_slot_free(p_run public.qorpera_execution_runs, p_connection_id uuid)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare v_owner uuid; v_worker uuid;
begin
	select link.owner_user_id into v_owner from public.qorpera_claude_login_links as link
	where link.connection_id = p_connection_id;
	if v_owner is null then return true; end if;
	if p_run.source_kind = 'wake' then
		select wake.source_id into v_worker from public.qorpera_wake_occurrences as wake
		where wake.id = p_run.source_id and wake.source_kind = 'worker-dispatch';
		if exists (select 1 from public.qorpera_claude_worker_leases as lease
			where lease.owner_user_id = v_owner and lease.worker_id = v_worker and lease.wake_id = p_run.source_id
				and public.qorpera_claude_worker_lease_live(lease)) then
			return true;
		end if;
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera_claude_worker_lease:' || v_owner::text, 0));
	return public.qorpera_claude_worker_active_count(v_owner, v_worker)
		< case when p_run.source_kind in ('session_turn', 'room_delivery')
			then public.qorpera_claude_worker_run_cap(v_owner) else public.qorpera_claude_background_cap(v_owner) end;
end $$;

alter table public.qorpera_folder_human_task_index add column started_on_claude boolean not null default false;
create function public.qorpera_human_task_started_on_claude()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.started_on_claude := exists (select 1 from public.qorpera_folder_commits as made
		join public.qorpera_execution_runs as run on run.id = coalesce(made.run_id, made.turn_run_id)
		where made.id = new.commit_id and made.environment_id = new.environment_id
			and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null);
	return new;
end $$;
create trigger qorpera_human_task_started_on_claude before insert on public.qorpera_folder_human_task_index
	for each row execute function public.qorpera_human_task_started_on_claude();

create function pg_temp.clp_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then raise exception '20260930988000 anchor found % time(s) in %', v_found, p_target; end if;
	execute replace(v_definition, p_old, p_new);
end $$;

do $$
declare v_target regprocedure;
begin
	foreach v_target in array array[
		'public.qorpera_execution_runtime_manifest(public.qorpera_execution_runs)',
		'public.qorpera_execution_runtime_manifest_head(public.qorpera_execution_runs)']::regprocedure[] loop
		perform pg_temp.clp_replace(v_target,
			$old$'threadEfforts','geminiChoice'] <> '{}'::jsonb$old$,
			$new$'threadEfforts','geminiChoice','claudeEngine'] <> '{}'::jsonb
		or ((v_manifest -> 'modelPolicy') ? 'claudeEngine'
			and v_manifest -> 'modelPolicy' -> 'claudeEngine' is distinct from '"conversation"'::jsonb)$new$);
	end loop;
end $$;

select pg_temp.clp_replace('public.qorpera_execution_run_model_authority()'::regprocedure,
	$old$	where sponsor.binding_id = new.sponsor_binding_id and sponsor.version = new.sponsor_version;
	if new.source_kind in$old$,
	$new$	where sponsor.binding_id = new.sponsor_binding_id and sponsor.version = new.sponsor_version;
	if public.qorpera_connection_claude_login(v_connection.id) is not null then
		new.model_provider := 'anthropic';
		new.model_id := public.qorpera_claude_run_model(new);
		new.model_selection := 'session_override';
		new.model_mapping_version := null;
		return new;
	end if;
	if new.source_kind in$new$);

select pg_temp.clp_replace('public.qorpera_starter_sponsor(uuid,uuid,uuid,uuid)'::regprocedure,
	$old$			and connection.owner_user_id = p_requester
			and connection.provider = coalesce(staff.model_provider, 'openai')
			and version.authorization_state = 'active' and version.allow_autonomous
			and version.native_harness <> 'claude-code'
$old$,
	$new$			and connection.owner_user_id = p_requester
			and version.authorization_state = 'active' and version.allow_autonomous
			and case when version.native_harness = 'claude-code'
				then connection.id = public.qorpera_sponsor_binding_connection(p_prefer_binding_id)
					and public.qorpera_active_bundle_claude_engine()
					and public.qorpera_claude_payer_stands(connection.id, p_profile_id, p_requester)
				else connection.provider = coalesce(staff.model_provider, 'openai') end
$new$);

select pg_temp.clp_replace('public.qorpera_folder_post_room_message(uuid,uuid,jsonb,uuid,bigint)'::regprocedure,
	$old$	if p_sponsor_binding_id is null or p_sponsor_version is null or not exists ($old$,
	$new$	select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
	from public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;
	if p_sponsor_binding_id is null or p_sponsor_version is null or not exists ($new$);
select pg_temp.clp_replace('public.qorpera_retry_room_delivery(uuid,uuid,bigint)'::regprocedure,
	$old$	if p_sponsor_binding_id is null or p_sponsor_version is null or not exists ($old$,
	$new$	select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
	from public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;
	if p_sponsor_binding_id is null or p_sponsor_version is null or not exists ($new$);
select pg_temp.clp_replace(
	'public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)'::regprocedure,
	$old$	if v_wake then
$old$,
	$new$	if v_wake then
		select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
		from public.qorpera_conversation_payer(v_session.id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;
$new$);
select pg_temp.clp_replace(
	'public.qorpera_answer_interaction(uuid,uuid,uuid,text,jsonb,uuid,bigint)'::regprocedure,
	$old$	if v_room.id is null and p_sponsor_binding_id is null and p_sponsor_version is null and exists ($old$,
	$new$	select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
	from public.qorpera_conversation_payer(p_session_id, v_user_id, p_sponsor_binding_id, p_sponsor_version) as payer;
	if v_room.id is null and p_sponsor_binding_id is null and p_sponsor_version is null and exists ($new$);

select pg_temp.clp_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$		v_actor := null; new.logical_computer_id := null;
	else raise exception 'Wake admission is unsupported'$old$,
	$new$		perform public.qorpera_assert_conversation_payer(new.session_id, new.sponsor_binding_id);
		v_actor := null; new.logical_computer_id := null;
	else raise exception 'Wake admission is unsupported'$new$);
select pg_temp.clp_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$		if new.source_kind = 'coworker' and exists (select 1 from public.qorpera_works_for_hand_off($old$,
	$new$		if new.source_kind = 'coworker' and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
			and exists (select 1 from public.qorpera_works_for_hand_off($new$);

select pg_temp.clp_replace('public.qorpera_guard_wake_identity()'::regprocedure,
	$old$begin
	if old.status = 'queued'$old$,
	$new$begin
	if new.sponsor_binding_id is distinct from old.sponsor_binding_id
		and (public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null
			or public.qorpera_binding_claude_login(old.sponsor_binding_id) is not null) then
		raise exception 'Work on a Claude login stays on it' using errcode = '42501'; end if;
	if old.status = 'queued'$new$);

select pg_temp.clp_replace('public.qorpera_folder_wake_authorized(public.qorpera_wake_occurrences)'::regprocedure,
	$old$		if public.qorpera_sponsor_version_is_chatgpt_plan(p_wake.sponsor_binding_id, p_wake.sponsor_version) then$old$,
	$new$		if public.qorpera_sponsor_version_is_chatgpt_plan(p_wake.sponsor_binding_id, p_wake.sponsor_version)
			or public.qorpera_binding_claude_login(p_wake.sponsor_binding_id) is not null then$new$);

select pg_temp.clp_replace('public.qorpera_coding_owner_payer(uuid,uuid,text,uuid)'::regprocedure,
	$old$begin
	if p_harness = 'gemini' then$old$,
	$new$begin
	if public.qorpera_binding_claude_login(p_run_binding_id) is not null then
		raise exception 'Coding from a conversation on Claude is not open yet' using errcode = '55000';
	end if;
	if p_harness = 'gemini' then$new$);
select pg_temp.clp_replace('public.qorpera_coding_owner_login(uuid,uuid,text)'::regprocedure,
	$old$		and connection.status = 'active'
$old$,
	$new$		and connection.status = 'active' and public.qorpera_connection_claude_login(connection.id) is null
$new$);
select pg_temp.clp_replace(
	'public.qorpera_coding_session_login_candidates(public.qorpera_runtime_workers,text)'::regprocedure,
	$old$		and connection.status = 'active' and version.allow_autonomous
$old$,
	$new$		and connection.status = 'active' and version.allow_autonomous
		and public.qorpera_connection_claude_login(connection.id) is null
$new$);
select pg_temp.clp_replace('public.qorpera_list_member_native_execution_connections(uuid)'::regprocedure,
	$old$				and connection.owner_user_id = v_user_id
				and capsule.compute_identity_id = v_identity.id$old$,
	$new$				and connection.owner_user_id = v_user_id
				and public.qorpera_connection_claude_login(connection.id) is null
				and capsule.compute_identity_id = v_identity.id$new$);

select pg_temp.clp_replace('public.qorpera_execution_sponsor_available(public.qorpera_execution_runs)'::regprocedure,
	$old$			and connection.status = 'active'
$old$,
	$new$			and connection.status = 'active'
			and (connection.provider <> 'anthropic' or public.qorpera_connection_claude_login(connection.id) is null
				or public.qorpera_claude_payer_stands(connection.id, p_run.profile_id, p_run.requested_by_user_id))
$new$);
select pg_temp.clp_replace('public.qorpera_reserve_execution_sponsor_authority(uuid)'::regprocedure,
	$old$	if v_active >= v_max_concurrent then
		return false;
	end if;
$old$,
	$new$	if v_active >= v_max_concurrent or not public.qorpera_claude_run_slot_free(v_run, v_connection.id) then
		return false;
	end if;
$new$);

create or replace function public.qorpera_claude_worker_waits(p_worker public.qorpera_runtime_workers)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_worker.harness is not distinct from 'claude-code'
		and coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id) is not null
		and public.qorpera_claude_worker_active_count(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id),
			p_worker.id)
			>= public.qorpera_claude_background_cap(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id))
$$;
select pg_temp.clp_replace(
	'public.qorpera_claude_worker_lease_take(public.qorpera_runtime_workers,uuid)'::regprocedure,
	$old$	if public.qorpera_claude_worker_active_count(v_owner, p_worker.id) >= v_cap then$old$,
	$new$	if public.qorpera_claude_worker_active_count(v_owner, p_worker.id)
		>= public.qorpera_claude_background_cap(v_owner) then$new$);
select pg_temp.clp_replace('public.qorpera_claude_worker_active_count(uuid,uuid)'::regprocedure,
	$old$		+ (select count(*)::integer
		   from public.qorpera_coding_sessions cs$old$,
	$new$		+ public.qorpera_claude_run_holds(p_owner_user_id, null, p_exclude_worker_id)
		+ (select count(*)::integer
		   from public.qorpera_coding_sessions cs$new$);
select pg_temp.clp_replace('public.qorpera_take_claude_login_renewal(uuid,text,uuid,text)'::regprocedure,
	$old$					and public.qorpera_claude_worker_lease_live(lease))
$old$,
	$new$					and public.qorpera_claude_worker_lease_live(lease))
				or public.qorpera_claude_run_holds(login.owner_user_id, login.id) > 0
$new$);

select pg_temp.clp_replace(target.fn, $old$'nativeHarness','codex-cli'$old$,
	$new$'nativeHarness',public.qorpera_native_harness_for(v_run.model_provider)$new$)
from (values ('public.qorpera_describe_native_tool_authority(jsonb)'::regprocedure),
	('public.qorpera_enforce_company_context_send()'::regprocedure)) as target(fn);
select pg_temp.clp_replace('public.qorpera_fence_native_context(uuid,jsonb,text[],jsonb)'::regprocedure,
	$old$'nativeHarness', 'codex-cli'$old$,
	$new$'nativeHarness', public.qorpera_native_harness_for(v_run.model_provider)$new$);
select pg_temp.clp_replace(
	'public.qorpera_folder_complete_run_job(uuid,text,uuid,text,uuid,uuid,uuid,jsonb)'::regprocedure,
	$old$v_run.model_provider, 'codex-cli')$old$,
	$new$v_run.model_provider,
		public.qorpera_native_harness_for(v_run.model_provider))$new$);
select pg_temp.clp_replace('public.qorpera_folder_native_actor(jsonb)'::regprocedure,
	$old$		or p_binding ->> 'provider' is distinct from 'openai'
		or p_binding ->> 'nativeHarness' is distinct from 'codex-cli' then$old$,
	$new$		or (p_binding ->> 'provider', p_binding ->> 'nativeHarness')
			not in (('openai', 'codex-cli'), ('anthropic', 'claude-code')) then$new$);
select pg_temp.clp_replace(
	'public.qorpera_runtime_claim_turn(uuid,public.qorpera_runner_jobs,public.qorpera_execution_runs)'::regprocedure,
	$old$		and (public.qorpera_run_worker(p_run.id)).harness is not distinct from 'claude-code' then$old$,
	$new$		and (p_run.model_provider = 'anthropic'
			or (public.qorpera_run_worker(p_run.id)).harness is not distinct from 'claude-code') then$new$);
select pg_temp.clp_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$		from public.qorpera_folder_human_task_sponsor(new.profile_id, new.requested_by_user_id, new.staff_agent_id) as payer;$old$,
	$new$		from public.qorpera_folder_human_task_sponsor(new.profile_id, new.requested_by_user_id, new.staff_agent_id) as payer
		where v_p31_mark.payer_user_id is not null or not v_p31_task.started_on_claude;$new$);
select pg_temp.clp_replace('public.qorpera_folder_human_tasks_company(uuid,integer)'::regprocedure,
	$old$				if v_binding is null then
$old$,
	$new$				if v_binding is null or (v_mark.payer_user_id is null and v_task.started_on_claude) then
$new$);
select pg_temp.clp_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$			where w.id = new.source_id and w.species = 'coding') then
$old$,
	$new$			where w.id = new.source_id and w.species = 'coding') then
			if public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null then
				raise exception 'Coding from a conversation on Claude is not open yet' using errcode = '55000'; end if;
$new$);
select pg_temp.clp_replace(target.fn, $old$		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) is distinct from 'coding'
$old$,
	$new$		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) = 'coding'
			and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null then
			v_problem := 'coding from a conversation on Claude is not open yet';
		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) is distinct from 'coding'
$new$)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_company_state_worker_rules') as target;
select pg_temp.clp_replace(target.fn, $old$	if v_origin_kind not in ('cofounder', 'automation') then$old$,
	$new$	if exists (select 1 from public.qorpera_execution_runs as run where run.id = p_parent_run_id
		and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
		raise exception 'Interface sessions from a conversation on Claude are not open yet' using errcode = '55000';
	end if;
	if v_origin_kind not in ('cofounder', 'automation') then$new$)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_native_surface_start_session') as target;

select pg_temp.clp_replace('public.qorpera_queue_agent_first_run(uuid,uuid,jsonb)'::regprocedure,
	$old$	if not found or p_sponsor is null then return null; end if;
	select * into v_input from public.qorpera_session_inputs where id = v_first.input_id for update;
$old$,
	$new$	if not found then return null; end if;
	select * into v_input from public.qorpera_session_inputs where id = v_first.input_id for update;
	if found and public.qorpera_session_wants_claude(v_input.session_id) then
		select jsonb_build_object('sponsorBindingId', payer.binding_id, 'sponsorVersion', payer.version,
			'computeIdentityId', link.compute_identity_id) into p_sponsor
		from public.qorpera_member_claude_payer(p_profile_id, v_input.author_user_id) as payer
		join public.qorpera_claude_login_links as link
			on link.connection_id = public.qorpera_sponsor_binding_connection(payer.binding_id);
	end if;
	if p_sponsor is null then return null; end if;
	select * into v_input from public.qorpera_session_inputs where id = v_first.input_id;
$new$);
select pg_temp.clp_replace(target.fn, $old$	if v_sponsor is null then
$old$, $new$	if v_sponsor is null and not public.qorpera_session_wants_claude(v_input.session_id) then
$new$)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_start_agent_first_run') as target;
select pg_temp.clp_replace(target.fn, $old$case when v_request is null then 'unavailable' else$old$,
	$new$case when v_request is null and public.qorpera_session_wants_claude(v_input.session_id) then 'sponsor_required'
			when v_request is null then 'unavailable' else$new$)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_start_agent_first_run') as target;
select pg_temp.clp_replace(target.fn,
	$old$			and public.qorpera_sponsor_version_is_chatgpt_plan(v_run.sponsor_binding_id, v_run.sponsor_version))$old$,
	$new$			and (public.qorpera_sponsor_version_is_chatgpt_plan(v_run.sponsor_binding_id, v_run.sponsor_version)
				or public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null))$new$)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_resolve_failed_execution_run') as target;
select pg_temp.clp_replace(
	'public.qorpera_take_member_session_account(uuid,uuid,uuid,uuid,uuid,bigint,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$						and not public.qorpera_connection_is_chatgpt_plan(waiting.connection_id)
						and (not$old$, $new$						and not public.qorpera_connection_is_chatgpt_plan(waiting.connection_id)
						and public.qorpera_connection_claude_login(waiting.connection_id) is null
						and (not$new$),
	($old$			and not public.qorpera_connection_is_chatgpt_plan(waiting.connection_id)
			and (not$old$, $new$			and not public.qorpera_connection_is_chatgpt_plan(waiting.connection_id)
			and public.qorpera_connection_claude_login(waiting.connection_id) is null
			and (not$new$)) as sides(old, new);
select pg_temp.clp_replace('public.qorpera_open_gemini_key_for_run(uuid,text,jsonb)'::regprocedure,
	$old$	v_lease := public.qorpera_model_login_run_binding(p_binding);$old$,
	$new$	v_lease := public.qorpera_payer_login_run_binding(p_binding);$new$);
select pg_temp.clp_replace('public.qorpera_record_claude_run_usage(jsonb,jsonb)'::regprocedure,
	$old$	v_run := public.qorpera_native_tool_locked_run(p_binding);$old$,
	$new$	perform 1 from public.qorpera_claude_logins as login where login.id = (select worker.claude_login_id
		from public.qorpera_wake_occurrences as wake join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
		where wake.run_id = public.qorpera_run_binding_id(p_binding, 'runId') and wake.source_kind = 'worker-dispatch')
	for update;
	v_run := public.qorpera_native_tool_locked_run(p_binding);$new$);
select pg_temp.clp_replace(
	'public.qorpera_company_state_routine_rules(uuid,uuid,jsonb,text,jsonb,boolean)'::regprocedure,
	$old$	if v_owner is null and not p_owner_in_unit then$old$,
	$new$	if p_actor ->> 'kind' = 'staff_agent' and exists (select 1 from public.qorpera_execution_runs run
		where run.id = (p_actor ->> 'runId')::uuid
			and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
		v_problem := 'a routine cannot be saved from a conversation on Claude yet; ask the member to save it, or to use another model';
	elsif v_owner is null and not p_owner_in_unit then$new$);
select pg_temp.clp_replace(
	'public.qorpera_folder_structured_decide(uuid,jsonb,uuid,integer,jsonb,text,text)'::regprocedure,
	$old$				if (p_actor ->> 'kind' = 'member'
						or (p_actor ->> 'kind' = 'staff_agent' and jsonb_typeof(p_actor -> 'runId') is distinct from 'string'))$old$,
	$new$				if p_actor ->> 'kind' = 'staff_agent' and exists (select 1 from public.qorpera_execution_runs run
					where run.id = (p_actor ->> 'runId')::uuid
						and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
					return jsonb_build_object('ok', false, 'reason', 'structured_rule', 'problems', jsonb_build_array(
						public.qorpera_company_state_problem('value', null, null,
							'a routine cannot be moved from a conversation on Claude yet; ask the member to move it'))); end if;
				if (p_actor ->> 'kind' = 'member'
						or (p_actor ->> 'kind' = 'staff_agent' and jsonb_typeof(p_actor -> 'runId') is distinct from 'string'))$new$);
select pg_temp.clp_replace('public.qorpera_claude_worker_default_login(uuid,uuid,uuid,uuid)'::regprocedure,
	$old$ and login.in_use
$old$,
	$new$
		and login.id is not distinct from coalesce((select public.qorpera_binding_claude_login(paid.sponsor_binding_id)
			from public.qorpera_execution_runs paid where paid.id = p_run_id), case when login.in_use then login.id end)
$new$);
select pg_temp.clp_replace(target.fn, sides.old, sides.new)
from (select fn.oid::regprocedure as fn from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
	and fn.proname = 'qorpera_company_state_index_worker') as target,
	(values ($old$claude_login_id = public.qorpera_claude_worker_login(p_profile_id, v_commit.requester_id),$old$,
		$new$claude_login_id = coalesce((select public.qorpera_binding_claude_login(paid.sponsor_binding_id)
					from public.qorpera_execution_runs paid where paid.id = v_commit.run_id),
					public.qorpera_claude_worker_login(p_profile_id, v_commit.requester_id)),$new$),
	($old$claude_login_id = public.qorpera_claude_worker_login(p_profile_id, v_worker.requested_by_user_id),$old$,
		$new$claude_login_id = coalesce((select public.qorpera_binding_claude_login(paid.sponsor_binding_id)
					from public.qorpera_execution_runs paid where paid.id = v_commit.run_id),
					public.qorpera_claude_worker_login(p_profile_id, v_worker.requested_by_user_id)),$new$)) as sides(old, new);
select pg_temp.clp_replace(target.fn,
	$old$	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_user::text, 0));
$old$,
	$new$	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_user::text, 0));
	perform 1 from public.qorpera_claude_logins as held where held.owner_user_id = v_user and held.status = 'active'
	order by held.id for update;
$new$)
from (values ('public.qorpera_sign_out_claude_login(uuid,uuid)'::regprocedure),
	('public.qorpera_use_claude_login(uuid)'::regprocedure)) as target(fn);
drop function pg_temp.clp_replace(regprocedure, text, text);

create function public.qorpera_native_login_run_binding(p_binding jsonb, p_provider text, p_native_harness text)
 RETURNS qorpera_native_provider_connection_leases
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_job public.qorpera_runner_jobs%rowtype;
	v_lease public.qorpera_native_provider_connection_leases%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	if jsonb_typeof(p_binding) is distinct from 'object'
		or (select array_agg(key order by key) from jsonb_object_keys(p_binding) as key)
			is distinct from array['assignmentId','computeIdentityId','credentialCapsuleId','jobId','leaseId','runId','runnerId']
		or exists (
			select 1 from jsonb_each(p_binding) as field
			where jsonb_typeof(field.value) <> 'string'
				or field.value #>> '{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
		) then
		raise exception 'model login run binding is invalid' using errcode = '22023';
	end if;
	select run.* into v_run from public.qorpera_execution_runs as run
	where run.id = (p_binding ->> 'runId')::uuid and run.job_id = (p_binding ->> 'jobId')::uuid;
	select job.* into v_job from public.qorpera_runner_jobs as job
	where job.id = (p_binding ->> 'jobId')::uuid and job.run_id = (p_binding ->> 'runId')::uuid;
	select lease.* into v_lease from public.qorpera_native_provider_connection_leases as lease
	where lease.id = (p_binding ->> 'leaseId')::uuid
		and lease.run_id = (p_binding ->> 'runId')::uuid and lease.job_id = (p_binding ->> 'jobId')::uuid
		and lease.runner_id = (p_binding ->> 'runnerId')::uuid
		and lease.assignment_id = (p_binding ->> 'assignmentId')::uuid
		and lease.credential_capsule_id = (p_binding ->> 'credentialCapsuleId')::uuid
		and lease.compute_identity_id = (p_binding ->> 'computeIdentityId')::uuid;
	if v_run.id is null or v_job.id is null or v_lease.id is null
		or v_job.status <> 'leased' or v_job.runner_id <> v_lease.runner_id
		or v_job.client_lease_id <> v_lease.assignment_id
		or v_job.lease_expires_at <= v_now
		or v_lease.status <> 'active' or v_lease.expires_at <= v_now
		or v_run.compute_identity_id is distinct from v_lease.compute_identity_id
		or public.qorpera_company_execution_paused(v_run.profile_id)
		or not public.qorpera_execution_sponsor_available(v_run)
		or not public.qorpera_execution_compute_available(v_run)
		or not exists (
			select 1 from public.qorpera_runners as runner
			join public.qorpera_member_compute_identities as identity on identity.id = runner.compute_identity_id
			where runner.id = v_lease.runner_id and runner.compute_identity_id = v_lease.compute_identity_id
				and runner.compute_recovery_epoch = identity.recovery_epoch
		)
		or not exists (
			select 1
			from public.qorpera_runner_assignments as assignment
			join public.qorpera_execution_sponsor_versions as sponsor
				on sponsor.binding_id = v_run.sponsor_binding_id and sponsor.version = v_run.sponsor_version
			join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
			join public.qorpera_provider_connection_versions as version
				on version.connection_id = sponsor.provider_connection_id
				and version.version = sponsor.provider_connection_version
			join public.qorpera_native_credential_capsules as capsule on capsule.id = version.credential_capsule_id
			join public.qorpera_member_compute_identities as identity on identity.id = v_run.compute_identity_id
			join public.qorpera_provider_execution_policies as policy
				on policy.provider = connection.provider
				and policy.authentication_mode = 'native_subscription'
				and policy.native_harness = version.native_harness
			where assignment.id = v_lease.assignment_id
				and assignment.run_id = v_run.id and assignment.job_id = v_job.id
				and assignment.runner_id = v_lease.runner_id
				and assignment.status = 'accepted' and assignment.expires_at > v_now
				and sponsor.provider_connection_id = v_lease.provider_connection_id
				and sponsor.provider_connection_version = v_lease.provider_connection_version
				and connection.provider = p_provider and connection.status = 'active'
				and version.authentication_mode = 'native_subscription'
				and version.native_harness = p_native_harness
				and version.authorization_state = 'active'
				and capsule.id = v_lease.credential_capsule_id and capsule.status = 'active'
				and capsule.compute_identity_id = v_lease.compute_identity_id
				and identity.status = 'active' and identity.profile_id = v_run.profile_id
				and policy.implementation_status = 'supported'
				and policy.enablement_status = 'enabled'
		) then
		raise exception 'model login run binding is unavailable' using errcode = '42501';
	end if;
	return v_lease;
end
$function$;

create function public.qorpera_payer_login_run_binding(p_binding jsonb)
returns public.qorpera_native_provider_connection_leases
language plpgsql security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_claude_login_links as link
		where link.credential_capsule_id = public.qorpera_run_binding_id(p_binding, 'credentialCapsuleId')) then
		return public.qorpera_native_login_run_binding(p_binding, 'anthropic', 'claude-code');
	end if;
	return public.qorpera_native_login_run_binding(p_binding, 'openai', 'codex-cli');
end $$;

create or replace function public.qorpera_claude_login_run(p_broker_authority_id uuid, p_broker_capability_sha256 text, p_binding jsonb, p_lock boolean, p_at_work boolean)
 RETURNS qorpera_claude_logins
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_lease public.qorpera_native_provider_connection_leases%rowtype;
	v_run public.qorpera_execution_runs%rowtype;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_owner uuid;
	v_principal public.qorpera_cloud_secret_broker_principals%rowtype;
	v_login public.qorpera_claude_logins%rowtype;
	v_claude public.qorpera_claude_worker_leases%rowtype;
	v_paid public.qorpera_claude_login_links%rowtype;
begin
	v_authority := public.qorpera_model_login_authority(p_broker_authority_id, p_broker_capability_sha256);
	select link.* into v_paid from public.qorpera_claude_login_links link
	where link.credential_capsule_id = public.qorpera_run_binding_id(p_binding, 'credentialCapsuleId');
	if p_lock then
		perform 1 from public.qorpera_claude_logins login where login.id = v_paid.login_id
			or login.id in (select lease.claude_login_id from public.qorpera_wake_occurrences wake
				join public.qorpera_claude_worker_leases lease on lease.wake_id = wake.id
				where wake.run_id = public.qorpera_run_binding_id(p_binding, 'runId'))
		order by login.id for update;
	end if;
	v_lease := public.qorpera_payer_login_run_binding(p_binding);
	select run.* into v_run from public.qorpera_execution_runs run where run.id = v_lease.run_id;
	v_worker := public.qorpera_run_worker(v_run.id);
	v_owner := coalesce(v_worker.requested_by_user_id, v_worker.owner_user_id);
	select principal.* into v_principal
	from public.qorpera_cloud_secret_broker_principals principal
	where principal.id = v_authority.principal_id and principal.status = 'active';
	if v_paid.login_id is not null and v_worker.harness is distinct from 'claude-code' then
		if p_lock then
			select login.* into v_login from public.qorpera_claude_logins login where login.id = v_paid.login_id for update;
		else
			select login.* into v_login from public.qorpera_claude_logins login where login.id = v_paid.login_id;
		end if;
		if v_run.id is null or v_run.profile_id is distinct from v_authority.profile_id
			or v_paid.profile_id is distinct from v_run.profile_id
			or v_principal.id is null or public.qorpera_company_account_vault(v_authority.profile_id) is distinct from v_principal.id
			or v_login.id is null or v_login.principal_id is distinct from v_principal.id
			or v_paid.owner_user_id is distinct from v_run.requested_by_user_id
			or v_login.owner_user_id is distinct from v_run.requested_by_user_id
			or not exists (select 1 from public.qorpera_execution_sponsor_reservations reservation
				where reservation.run_id = v_run.id and reservation.status = 'reserved'
					and reservation.provider_connection_id = v_paid.connection_id) then
			raise exception 'Claude login is unavailable to this run' using errcode = '42501';
		end if;
		return v_login;
	end if;
	select lease.* into v_claude
	from public.qorpera_claude_worker_leases lease
	where lease.owner_user_id = v_owner
		and lease.worker_id = v_worker.id
		and lease.wake_id = v_worker.occurrence_id
	order by lease.slot
	limit 1;
	if p_lock then
		select login.* into v_login from public.qorpera_claude_logins login where login.id = v_claude.claude_login_id for update;
	else
		select login.* into v_login from public.qorpera_claude_logins login where login.id = v_claude.claude_login_id;
	end if;
	if v_run.id is null or v_run.profile_id is distinct from v_authority.profile_id
		or v_worker.id is null or v_worker.species not in ('in-house', 'coding')
		or v_worker.harness is distinct from 'claude-code' or (p_at_work and v_worker.state is distinct from 'active')
		or v_principal.id is null or public.qorpera_company_account_vault(v_authority.profile_id) is distinct from v_principal.id
		or v_login.id is null or v_login.principal_id is distinct from v_principal.id
		or v_login.owner_user_id is distinct from v_owner
		or v_claude.owner_user_id is null or v_claude.worker_id is distinct from v_worker.id
		or v_claude.wake_id is distinct from v_worker.occurrence_id
		or not exists (select 1 from public.qorpera_wake_occurrences wake where wake.id = v_claude.wake_id and wake.run_id = v_run.id)
		or not public.qorpera_claude_worker_lease_live(v_claude) then
		raise exception 'Claude login is unavailable to this run' using errcode = '42501';
	end if;
	return v_login;
end $function$;
create or replace function public.qorpera_model_login_run_binding(p_binding jsonb)
returns public.qorpera_native_provider_connection_leases
language plpgsql security definer set search_path = '' as $$
begin
	return public.qorpera_native_login_run_binding(p_binding, 'openai', 'codex-cli');
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_active_bundle_claude_engine()',
		'public.qorpera_native_harness_for(text)',
		'public.qorpera_connection_claude_login(uuid)',
		'public.qorpera_binding_claude_login(uuid)',
		'public.qorpera_claude_payer_stands(uuid,uuid,uuid)',
		'public.qorpera_session_wants_claude(uuid)',
		'public.qorpera_session_model_claude_engine()',
		'public.qorpera_link_member_claude_login(uuid,uuid,uuid)',
		'public.qorpera_member_claude_payer(uuid,uuid)',
		'public.qorpera_conversation_payer(uuid,uuid,uuid,bigint)',
		'public.qorpera_assert_conversation_payer(uuid,uuid)',
		'public.qorpera_turn_request_payer_follows_model()',
		'public.qorpera_claude_run_admitted(public.qorpera_execution_runs,uuid)',
		'public.qorpera_claude_run_model(public.qorpera_execution_runs)',
		'public.qorpera_claude_login_ended()',
		'public.qorpera_claude_run_holds(uuid,uuid,uuid)',
		'public.qorpera_claude_background_cap(uuid)',
		'public.qorpera_claude_run_slot_free(public.qorpera_execution_runs,uuid)',
		'public.qorpera_run_binding_id(jsonb,text)',
		'public.qorpera_sponsor_version_keeps_claude_login()',
		'public.qorpera_human_task_started_on_claude()',
		'public.qorpera_payer_login_run_binding(jsonb)',
		'public.qorpera_native_login_run_binding(jsonb,text,text)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
