set local lock_timeout = '3s';

alter table public.qorpera_claude_logins
	add column kind text not null default 'plan',
	add constraint qorpera_claude_logins_kind check (kind in ('plan', 'api_key')),
	add constraint qorpera_claude_logins_key_only check (kind = 'plan' or (sign_in_session_id is null
		and provider_account_reference is null and provider_account_email is null and usage is null and usage_read_at is null
		and resets is null and last_reset is null and model_limit_until is null and renewal_token is null and renewed_at is null));

create table public.qorpera_claude_keys (
	login_id uuid primary key references public.qorpera_claude_logins(id) on delete cascade,
	key_hint text not null check (key_hint ~ '^…[A-Za-z0-9_-]{4}$'),
	monthly_cap_cents bigint check (monthly_cap_cents between 100 and 10000000),
	spend_month text not null default to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM')
		check (spend_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	month_spend_microusd bigint not null default 0 check (month_spend_microusd >= 0),
	hold_until timestamptz,
	hold_reason text check (hold_reason in ('credit', 'own_limit', 'anthropic_cap', 'busy')),
	checked_at timestamptz,
	constraint qorpera_claude_keys_hold check ((hold_until is null) = (hold_reason is null))
);
create table public.qorpera_claude_key_tickets (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	owner_user_id uuid not null references auth.users(id) on delete cascade,
	broker_authority_id uuid not null references public.qorpera_cloud_secret_broker_authorities(id) on delete cascade,
	principal_id uuid not null references public.qorpera_cloud_secret_broker_principals(id) on delete cascade,
	key_id text not null check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
	claude_login_id uuid not null unique default extensions.gen_random_uuid(),
	replaces_login_id uuid references public.qorpera_claude_logins(id) on delete cascade,
	monthly_cap_cents bigint check (monthly_cap_cents between 100 and 10000000),
	use_now boolean not null,
	capability_sha256 text not null check (capability_sha256 ~ '^[0-9a-f]{64}$'),
	status text not null default 'pending' check (status in ('pending', 'completed', 'expired')),
	created_at timestamptz not null default clock_timestamp(),
	expires_at timestamptz not null,
	completed_at timestamptz
);
create index qorpera_claude_key_tickets_owner on public.qorpera_claude_key_tickets(owner_user_id, status);
create index qorpera_claude_key_tickets_replaces on public.qorpera_claude_key_tickets(replaces_login_id)
	where replaces_login_id is not null;
alter table public.qorpera_claude_keys enable row level security;
alter table public.qorpera_claude_key_tickets enable row level security;
revoke all on public.qorpera_claude_keys, public.qorpera_claude_key_tickets
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function pg_temp.cok_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then
		raise exception '20260930996000 anchor found % time(s) in %: %', v_found, p_target, left(p_old, 120); end if;
	execute replace(v_definition, p_old, p_new);
end $$;

create function public.qorpera_active_bundle_claude_keys()
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_active_bundle_claude_engine()
		and coalesce((select bundle.manifest_head #>> '{modelPolicy,claudeKeys}' = 'member'
			from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id
			where active.singleton), false)
$$;

do $$
declare v_target regprocedure;
begin
	foreach v_target in array array[
		'public.qorpera_execution_runtime_manifest(public.qorpera_execution_runs)',
		'public.qorpera_execution_runtime_manifest_head(public.qorpera_execution_runs)']::regprocedure[] loop
		perform pg_temp.cok_replace(v_target, $old$'threadEfforts','geminiChoice','claudeEngine'] <> '{}'::jsonb$old$,
			$new$'threadEfforts','geminiChoice','claudeEngine','claudeKeys'] <> '{}'::jsonb
		or ((v_manifest -> 'modelPolicy') ? 'claudeKeys'
			and v_manifest -> 'modelPolicy' -> 'claudeKeys' is distinct from '"member"'::jsonb)$new$);
	end loop;
end $$;

create function public.qorpera_claude_keys_open(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_active_bundle_claude_keys() and public.qorpera_account_model_logins_enabled()
		and public.qorpera_company_account_vault(p_profile_id) is not null
		and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
			and member.user_id = p_user_id and member.role in ('owner', 'admin', 'contributor'))
$$;

create function public.qorpera_claude_login_open_here(p_login_id uuid, p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select case login.kind when 'api_key' then public.qorpera_claude_keys_open(p_profile_id, login.owner_user_id)
			else public.qorpera_claude_sign_in_open(p_profile_id, login.owner_user_id) end
		from public.qorpera_claude_logins as login where login.id = p_login_id), false)
$$;

create function public.qorpera_claude_login_is_key(p_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_logins as login where login.id = p_login_id and login.kind = 'api_key')
$$;
create function public.qorpera_binding_claude_key(p_binding_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select login.id from public.qorpera_claude_logins as login
	where login.id = public.qorpera_binding_claude_login(p_binding_id) and login.kind = 'api_key'
$$;

create function public.qorpera_claude_key_month_spend(p_key public.qorpera_claude_keys)
returns bigint language sql stable security definer set search_path = '' as $$
	select case when p_key.spend_month = to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM')
		then p_key.month_spend_microusd else 0 end
$$;
create function public.qorpera_claude_key_hold(p_login_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select null::jsonb
$$;
create function public.qorpera_claude_key_trouble(p_login_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select null::text
$$;
create function public.qorpera_claude_key_remaining(p_login_id uuid)
returns bigint language sql stable security definer set search_path = '' as $$
	select greatest(key.monthly_cap_cents * 10000 - public.qorpera_claude_key_month_spend(key), 0)
	from public.qorpera_claude_keys as key where key.login_id = p_login_id and key.monthly_cap_cents is not null
$$;

select pg_temp.cok_replace('public.qorpera_claude_login_listed(public.qorpera_claude_logins)'::regprocedure,
	$old$		'lastReset', p_login.last_reset)$old$, $new$		'lastReset', p_login.last_reset, 'kind', p_login.kind)
		|| coalesce((select jsonb_build_object('keyHint', key.key_hint, 'monthlyCapCents', key.monthly_cap_cents,
				'monthSpendMicrousd', public.qorpera_claude_key_month_spend(key),
				'hold', public.qorpera_claude_key_hold(key.login_id), 'trouble', public.qorpera_claude_key_trouble(key.login_id))
			from public.qorpera_claude_keys as key where key.login_id = p_login.id and p_login.kind = 'api_key'), '{}'::jsonb)$new$);
select pg_temp.cok_replace('public.qorpera_list_claude_logins(uuid)'::regprocedure,
	$old$		'readable', $old$, $new$		'keyOpen', public.qorpera_claude_keys_open(p_profile_id, v_user),
		'readable', $new$);

create or replace function public.qorpera_claude_login_in_use_default()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.status = 'revoked' then
		new.in_use := false;
	elsif new.kind = 'plan' and new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') and not new.in_use then
		perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || new.owner_user_id::text, 0));
		new.in_use := not exists (select 1 from public.qorpera_claude_logins as claude
			where claude.owner_user_id = new.owner_user_id and claude.in_use);
	end if;
	return new;
end $$;
select pg_temp.cok_replace('public.qorpera_claude_login_in_use_held()'::regprocedure,
	$old$			where claude.owner_user_id = new.owner_user_id and claude.in_use) then$old$,
	$new$			where claude.owner_user_id = new.owner_user_id and (claude.in_use or claude.kind = 'api_key')) then$new$);

select pg_temp.cok_replace('public.qorpera_move_claude_login_work(uuid,uuid)'::regprocedure,
	$old$		and lower(btrim(next.provider_account_email)) = lower(btrim(old.provider_account_email))
	where old.id = p_from and old.status <> 'revoked' and btrim(old.provider_account_email) <> '';$old$,
	$new$		and next.kind = old.kind and (old.kind = 'api_key'
			or (lower(btrim(next.provider_account_email)) = lower(btrim(old.provider_account_email))
				and btrim(old.provider_account_email) <> ''))
	where old.id = p_from and old.status <> 'revoked';$new$);
select pg_temp.cok_replace('public.qorpera_link_member_claude_login(uuid,uuid,uuid)'::regprocedure,
	$old$		v_login.provider_account_reference, v_login.provider_account_email, 'personal_subscription',$old$,
	$new$		v_login.provider_account_reference, v_login.provider_account_email,
		case v_login.kind when 'api_key' then 'member_api_key' else 'personal_subscription' end,$new$);
select pg_temp.cok_replace('public.qorpera_claude_login_opened(uuid,text,jsonb,boolean)'::regprocedure,
	$old$		'encryptedEnvelopeBase64', encode(v_login.encrypted_envelope, 'base64'));$old$,
	$new$		'encryptedEnvelopeBase64', encode(v_login.encrypted_envelope, 'base64'))
		|| case v_login.kind when 'api_key' then jsonb_build_object('kind', 'api_key',
			'remainingMicrousd', public.qorpera_claude_key_remaining(v_login.id)) else '{}'::jsonb end;$new$);

create function public.qorpera_member_live_claude_key(p_user_id uuid, p_principal_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select login.id from public.qorpera_claude_logins as login where login.owner_user_id = p_user_id
		and login.principal_id = p_principal_id and login.kind = 'api_key' and login.status <> 'revoked'
	order by login.created_at desc, login.id limit 1
$$;

create function public.qorpera_begin_claude_key_save(p_profile_id uuid, p_monthly_cap_cents bigint, p_no_limit boolean,
	p_use boolean, p_replace boolean default false)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_user uuid := auth.uid();
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_key_id text;
	v_live uuid;
	v_ticket public.qorpera_claude_key_tickets%rowtype;
	v_capability text := encode(extensions.gen_random_bytes(32), 'hex');
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or not exists (select 1
		from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = v_user
			and member.role in ('owner', 'admin', 'contributor')) then
		raise exception 'Editor membership required' using errcode = '42501'; end if;
	if p_no_limit is null or p_use is null or p_replace is null or (p_monthly_cap_cents is null) <> p_no_limit
		or p_monthly_cap_cents not between 100 and 10000000 then
		raise exception 'Say a monthly limit from 1 to 100,000 dollars, or no limit' using errcode = '22023'; end if;
	if not public.qorpera_claude_keys_open(p_profile_id, v_user) then
		raise exception 'Claude API keys are not open in this company' using errcode = '55000'; end if;
	select authority.* into strict v_authority from public.qorpera_cloud_secret_broker_authorities as authority
	join public.qorpera_cloud_secret_broker_principals as principal on principal.id = authority.principal_id
	where authority.profile_id = p_profile_id and authority.status = 'active' and principal.status = 'active'
	order by authority.created_at desc, authority.id limit 1;
	select principal.key_id into strict v_key_id from public.qorpera_cloud_secret_broker_principals as principal
	where principal.id = v_authority.principal_id;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_user::text, 0));
	v_live := public.qorpera_member_live_claude_key(v_user, v_authority.principal_id);
	if v_live is not null and not p_replace then
		raise exception 'You already have a Claude API key here. Replace it instead.' using errcode = '23505'; end if;
	delete from public.qorpera_claude_key_tickets where owner_user_id = v_user and expires_at < clock_timestamp() - interval '1 day';
	update public.qorpera_claude_key_tickets set status = 'expired'
	where owner_user_id = v_user and status = 'pending' and expires_at <= clock_timestamp();
	insert into public.qorpera_claude_key_tickets(profile_id, owner_user_id, broker_authority_id, principal_id, key_id,
		replaces_login_id, monthly_cap_cents, use_now, capability_sha256, expires_at)
	values (p_profile_id, v_user, v_authority.id, v_authority.principal_id, v_key_id, v_live, p_monthly_cap_cents, p_use,
		encode(extensions.digest(v_capability, 'sha256'), 'hex'), clock_timestamp() + interval '10 minutes')
	returning * into v_ticket;
	return jsonb_build_object('schema', 'qorpera.claude-key-ticket/v1', 'ticketId', v_ticket.id, 'capability', v_capability,
		'serviceOrigin', v_authority.service_origin, 'profileId', p_profile_id, 'expiresAt', v_ticket.expires_at);
end $$;

create function public.qorpera_claude_key_ticket(p_broker_authority_id uuid, p_broker_capability_sha256 text, p_ticket_id uuid,
	p_capability_sha256 text)
returns public.qorpera_claude_key_tickets language plpgsql stable security definer set search_path = '' as $$
declare v_authority public.qorpera_cloud_secret_broker_authorities%rowtype; v_ticket public.qorpera_claude_key_tickets%rowtype;
begin
	v_authority := public.qorpera_model_login_authority(p_broker_authority_id, p_broker_capability_sha256);
	select ticket.* into v_ticket from public.qorpera_claude_key_tickets as ticket where ticket.id = p_ticket_id
		and ticket.capability_sha256 = p_capability_sha256 and ticket.broker_authority_id = v_authority.id
		and ticket.principal_id = v_authority.principal_id and ticket.profile_id = v_authority.profile_id;
	if v_ticket.id is null then
		raise exception 'Claude key ticket is unavailable' using errcode = '42501'; end if;
	return v_ticket;
end $$;
create function public.qorpera_claude_key_ticket_stands(p_ticket public.qorpera_claude_key_tickets)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_ticket.status = 'pending' and p_ticket.expires_at > clock_timestamp()
		and public.qorpera_company_account_vault(p_ticket.profile_id) = p_ticket.principal_id
		and exists (select 1 from public.qorpera_cloud_secret_broker_principals as principal
			where principal.id = p_ticket.principal_id and principal.key_id = p_ticket.key_id)
		and public.qorpera_claude_keys_open(p_ticket.profile_id, p_ticket.owner_user_id)
$$;

create function public.qorpera_describe_claude_key_ticket(p_broker_authority_id uuid, p_broker_capability_sha256 text,
	p_ticket_id uuid, p_capability_sha256 text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_ticket public.qorpera_claude_key_tickets%rowtype;
begin
	v_ticket := public.qorpera_claude_key_ticket(p_broker_authority_id, p_broker_capability_sha256, p_ticket_id, p_capability_sha256);
	if public.qorpera_claude_key_ticket_stands(v_ticket) is not true then
		raise exception 'Claude key ticket is unavailable' using errcode = '42501'; end if;
	return jsonb_build_object('schema', 'qorpera.claude-key-ticket-description/v1', 'ticketId', v_ticket.id,
		'profileId', v_ticket.profile_id, 'ownerUserId', v_ticket.owner_user_id, 'claudeLoginId', v_ticket.claude_login_id,
		'keyId', v_ticket.key_id, 'expiresAt', v_ticket.expires_at);
end $$;

create function public.qorpera_complete_claude_key_save(p_broker_authority_id uuid, p_broker_capability_sha256 text,
	p_ticket_id uuid, p_capability_sha256 text, p_key_id text, p_encrypted_envelope_base64 text, p_envelope_sha256 text,
	p_key_hint text, p_checked boolean)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_ticket public.qorpera_claude_key_tickets%rowtype;
	v_saved public.qorpera_claude_logins%rowtype;
	v_old public.qorpera_claude_logins%rowtype;
	v_last public.qorpera_claude_keys%rowtype;
	v_envelope bytea;
begin
	v_ticket := public.qorpera_claude_key_ticket(p_broker_authority_id, p_broker_capability_sha256, p_ticket_id, p_capability_sha256);
	if p_key_id is distinct from v_ticket.key_id or coalesce(p_envelope_sha256, '') !~ '^[0-9a-f]{64}$'
		or char_length(coalesce(p_encrypted_envelope_base64, '')) not between 1 and 180000
		or coalesce(p_key_hint, '') !~ '^…[A-Za-z0-9_-]{4}$' or p_checked is null then
		raise exception 'Claude key completion is invalid' using errcode = '22023'; end if;
	begin
		v_envelope := decode(p_encrypted_envelope_base64, 'base64');
	exception when others then
		raise exception 'Claude key completion is invalid' using errcode = '22023';
	end;
	if octet_length(v_envelope) not between 1 and 131072
		or encode(extensions.digest(v_envelope, 'sha256'), 'hex') <> p_envelope_sha256 then
		raise exception 'Claude key completion is invalid' using errcode = '22023'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_ticket.owner_user_id::text, 0));
	select ticket.* into strict v_ticket from public.qorpera_claude_key_tickets as ticket where ticket.id = v_ticket.id for update;
	perform 1 from public.qorpera_claude_logins as held where held.owner_user_id = v_ticket.owner_user_id
		and held.status <> 'revoked' order by held.id for update;
	select login.* into v_saved from public.qorpera_claude_logins as login where login.id = v_ticket.claude_login_id;
	if v_saved.id is not null then
		if v_saved.envelope_sha256 is distinct from p_envelope_sha256 then
			raise exception 'This Claude key is already saved' using errcode = '55000'; end if;
		return jsonb_build_object('schema', 'qorpera.claude-key-saved/v1', 'loginId', v_saved.id, 'keyHint',
			(select key.key_hint from public.qorpera_claude_keys as key where key.login_id = v_saved.id));
	end if;
	if public.qorpera_claude_key_ticket_stands(v_ticket) is not true then
		raise exception 'Claude key ticket is unavailable' using errcode = '42501'; end if;
	if public.qorpera_member_live_claude_key(v_ticket.owner_user_id, v_ticket.principal_id)
		is distinct from v_ticket.replaces_login_id then
		raise exception 'Your Claude API key changed meanwhile. Start again.' using errcode = '55000'; end if;
	select login.* into v_old from public.qorpera_claude_logins as login where login.id = v_ticket.replaces_login_id;
	select key.* into v_last from public.qorpera_claude_keys as key where key.login_id = (select login.id
		from public.qorpera_claude_logins as login where login.owner_user_id = v_ticket.owner_user_id
			and login.principal_id = v_ticket.principal_id and login.kind = 'api_key'
		order by login.created_at desc, login.id limit 1)
	for update;
	insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
		envelope_sha256, kind, created_at)
	values (v_ticket.claude_login_id, v_ticket.owner_user_id, v_ticket.principal_id, extensions.gen_random_uuid(), p_key_id,
		v_envelope, p_envelope_sha256, 'api_key', clock_timestamp());
	insert into public.qorpera_claude_keys(login_id, key_hint, monthly_cap_cents, spend_month, month_spend_microusd, checked_at)
	values (v_ticket.claude_login_id, p_key_hint, v_ticket.monthly_cap_cents,
		coalesce(v_last.spend_month, to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM')),
		coalesce(v_last.month_spend_microusd, 0), case when p_checked then clock_timestamp() end);
	if v_old.id is not null then
		perform public.qorpera_move_claude_login_work(v_old.id, v_ticket.claude_login_id);
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = clock_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null
		where id = v_old.id;
	end if;
	if v_ticket.use_now or coalesce(v_old.in_use, false) then
		update public.qorpera_claude_logins set in_use = false where owner_user_id = v_ticket.owner_user_id and in_use;
		update public.qorpera_claude_logins set in_use = true where id = v_ticket.claude_login_id;
	end if;
	if v_old.id is not null then
		perform public.qorpera_release_claude_paused_runs(v_ticket.claude_login_id, true); end if;
	update public.qorpera_claude_key_tickets set status = 'completed', completed_at = clock_timestamp() where id = v_ticket.id;
	return jsonb_build_object('schema', 'qorpera.claude-key-saved/v1', 'loginId', v_ticket.claude_login_id, 'keyHint', p_key_hint);
end $$;

create function public.qorpera_refuse_claude_key_cost()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC05', 'message',
		'This moves your new Claude work to your API key. Anthropic bills you for what it uses.',
		'details', null, 'hint', null)::text, detail = '{"status":409,"headers":{}}';
end $$;

drop function public.qorpera_use_claude_login(uuid);
create function public.qorpera_use_claude_login(p_login_id uuid, p_costs_money boolean default false)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_user uuid := auth.uid();
	v_login public.qorpera_claude_logins%rowtype;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or p_login_id is null then
		raise exception 'Claude login is unavailable' using errcode = '42501'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_user::text, 0));
	perform 1 from public.qorpera_claude_logins as held where held.owner_user_id = v_user and held.status = 'active'
	order by held.id for update;
	select claude.* into v_login from public.qorpera_claude_logins as claude
	where claude.id = p_login_id and claude.owner_user_id = v_user and claude.status = 'active'
	for update;
	if v_login.id is null or (v_login.kind = 'api_key' and not public.qorpera_active_bundle_claude_keys()) then
		raise exception 'Claude login is unavailable' using errcode = '42501'; end if;
	if v_login.kind = 'api_key' and p_costs_money is not true and not exists (select 1 from public.qorpera_claude_logins as held
		where held.owner_user_id = v_user and held.in_use and held.kind = 'api_key') then
		perform public.qorpera_refuse_claude_key_cost(); end if;
	update public.qorpera_claude_logins set in_use = false
	where owner_user_id = v_user and in_use and id <> v_login.id;
	update public.qorpera_claude_logins set in_use = true where id = v_login.id and not in_use;
	return jsonb_build_object('schema', 'qorpera.claude-login-use/v1', 'loginId', v_login.id,
		'logins', public.qorpera_claude_logins_listed(v_user));
end $$;

drop function public.qorpera_sign_out_claude_login(uuid);
drop function public.qorpera_sign_out_claude_login(uuid, uuid);
create function public.qorpera_sign_out_claude_login(p_login_id uuid, p_next_login_id uuid default null,
	p_costs_money boolean default false, p_none boolean default false)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_user uuid := auth.uid();
	v_login public.qorpera_claude_logins%rowtype;
	v_next public.qorpera_claude_logins%rowtype;
	v_none boolean;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null then
		raise exception 'Claude login is unavailable' using errcode = '42501'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_user::text, 0));
	perform 1 from public.qorpera_claude_logins as held where held.owner_user_id = v_user and held.status <> 'revoked'
	order by held.id for update;
	select claude.* into v_login from public.qorpera_claude_logins as claude
	where claude.id = p_login_id and claude.owner_user_id = v_user
	for update;
	if v_login.id is null then
		raise exception 'Claude login is unavailable' using errcode = '42501'; end if;
	v_none := p_none is true and exists (select 1 from public.qorpera_claude_logins as claude
		where claude.owner_user_id = v_user and claude.kind = 'api_key');
	if v_none and p_next_login_id is not null then
		raise exception 'Name the next Claude login, or none' using errcode = '22023'; end if;
	if v_login.in_use and not v_none and exists (select 1 from public.qorpera_claude_logins as claude
		where claude.owner_user_id = v_user and claude.status = 'active' and claude.id <> v_login.id) then
		select claude.* into v_next from public.qorpera_claude_logins as claude
		where claude.id = p_next_login_id and claude.owner_user_id = v_user and claude.status = 'active'
			and claude.id <> v_login.id
			and (claude.kind = 'plan' or public.qorpera_active_bundle_claude_keys())
		for update;
		if v_next.id is null then
			raise exception 'This Claude login is in use. Choose the Claude login that new Claude work moves to, then sign out.'
				using errcode = '55000'; end if;
		if v_next.kind = 'api_key' and v_login.kind = 'plan' and p_costs_money is not true then
			perform public.qorpera_refuse_claude_key_cost(); end if;
	elsif v_login.status <> 'revoked' and p_next_login_id is not null then
		raise exception 'A next Claude login is chosen only when you sign out of the one in use while others remain.'
			using errcode = '22023';
	end if;
	update public.qorpera_claude_logins
	set status = 'revoked', revoked_at = coalesce(revoked_at, statement_timestamp()), key_id = null,
		encrypted_envelope = null, envelope_sha256 = null, in_use = false
	where id = v_login.id and status <> 'revoked';
	if v_next.id is not null then
		update public.qorpera_claude_logins set in_use = true where id = v_next.id;
	end if;
	return jsonb_build_object('schema', 'qorpera.claude-login-sign-out/v1', 'loginId', v_login.id, 'status', 'revoked');
end $$;

create function public.qorpera_end_departed_member_claude_keys()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_claude_logins as login where login.owner_user_id = old.user_id
			and login.kind = 'api_key' and login.status <> 'revoked')
		and not exists (select 1 from public.qorpera_profile_members as member where member.user_id = old.user_id) then
		perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || old.user_id::text, 0));
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = clock_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null
		where owner_user_id = old.user_id and kind = 'api_key' and status <> 'revoked';
	end if;
	return null;
end $$;
create trigger qorpera_end_departed_member_claude_keys after delete on public.qorpera_profile_members
	for each row execute function public.qorpera_end_departed_member_claude_keys();

select pg_temp.cok_replace(caller.target::regprocedure, caller.old, caller.new) from (values
	('public.qorpera_link_member_claude_login(uuid,uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_user_id)',
		'qorpera_claude_login_open_here(p_login_id, p_profile_id)'),
	('public.qorpera_claude_login_run_refusal(public.qorpera_claude_logins,uuid)',
		'qorpera_claude_sign_in_open(p_profile_id, p_login.owner_user_id)', 'qorpera_claude_login_open_here(p_login.id, p_profile_id)'),
	('public.qorpera_claude_payer_stands(uuid,uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_requester)',
		'qorpera_claude_login_open_here(login.id, p_profile_id)'),
	('public.qorpera_claude_binding_state(uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, link.owner_user_id)',
		'qorpera_claude_login_open_here(login.id, p_profile_id)'),
	('public.qorpera_claude_binding_state(uuid,uuid)', 'connection.id as connection_id, login.status,',
		'connection.id as connection_id, login.status, login.kind,'),
	('public.qorpera_claude_binding_state(uuid,uuid)', $old$		when v_paid.stands is not true then 'ended'$old$,
		$new$		when v_paid.kind = 'api_key' and not public.qorpera_active_bundle_claude_keys() then 'off'
		when v_paid.stands is not true then 'ended'$new$),
	('public.qorpera_run_waits_for_sign_in(public.qorpera_execution_runs)', 'qorpera_claude_sign_in_open(p_run.profile_id, link.owner_user_id)',
		'qorpera_claude_login_open_here(login.id, p_run.profile_id)'),
	('public.qorpera_claude_worker_default_login(uuid,uuid,uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_member_user_id)',
		'qorpera_claude_login_open_here(login.id, p_profile_id)'),
	('public.qorpera_claude_worker_login(uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_member_user_id)',
		'qorpera_claude_login_open_here(login.id, p_profile_id)'),
	('public.qorpera_coding_claude_login(uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_owner_user_id)',
		'qorpera_claude_login_open_here(login.id, p_profile_id)'),
	('public.qorpera_coding_session_login_state(public.qorpera_runtime_workers)', $old$public.qorpera_claude_sign_in_open(
				p_worker.profile_id,
				coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id)
			)$old$, $new$public.qorpera_claude_login_open_here(public.qorpera_claude_worker_login_now(p_worker), p_worker.profile_id)$new$),
	('public.qorpera_member_claude_may_pay(uuid,uuid)', $old$public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
		and exists (select 1 from public.qorpera_claude_logins as login where login.owner_user_id = p_user_id and login.in_use
			and login.status in ('active', 'needs_sign_in'))$old$, $new$exists (select 1 from public.qorpera_claude_logins as login
			where login.owner_user_id = p_user_id and login.in_use and login.status in ('active', 'needs_sign_in')
				and public.qorpera_claude_login_open_here(login.id, p_profile_id))$new$),
	('public.qorpera_member_claude_state(uuid,uuid)', 'qorpera_claude_sign_in_open(p_profile_id, p_user_id)',
		'qorpera_claude_login_open_here(v_login.id, p_profile_id)'),
	('public.qorpera_member_may_pick_claude(uuid,uuid)', $old$		and public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
$old$, ''),
	('public.qorpera_member_may_pick_claude(uuid,uuid)', $old$login.status = 'active' and login.in_use)$old$,
		$new$login.status = 'active' and login.in_use
				and public.qorpera_claude_login_open_here(login.id, p_profile_id))$new$),
	('public.qorpera_member_may_talk_on_claude(uuid,uuid)', $old$		and public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
$old$, ''),
	('public.qorpera_member_may_talk_on_claude(uuid,uuid)', 'login.principal_id = public.qorpera_company_account_vault(p_profile_id))',
		$new$login.principal_id = public.qorpera_company_account_vault(p_profile_id)
				and public.qorpera_claude_login_open_here(login.id, p_profile_id))$new$),
	('public.qorpera_member_claude_conversation_default_open(uuid,uuid)',
		$old$			and exists (select 1 from public.qorpera_claude_sign_in_members as member where member.user_id = p_user_id)
$old$, ''),
	('public.qorpera_member_claude_conversation_default_open(uuid,uuid)', $old$login.status = 'active' and login.in_use)$old$,
		$new$login.status = 'active' and login.in_use
					and case login.kind when 'api_key' then public.qorpera_active_bundle_claude_keys()
						else exists (select 1 from public.qorpera_claude_sign_in_members as member where member.user_id = p_user_id) end)$new$),
	('public.qorpera_member_claude_default_available(uuid,uuid)', $old$login.status = 'active' and login.in_use)$old$,
		$new$login.status = 'active' and login.in_use
					and (login.kind = 'plan' or public.qorpera_active_bundle_claude_keys()))$new$)
) as caller(target, old, new);

drop function pg_temp.cok_replace(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_active_bundle_claude_keys()',
		'public.qorpera_claude_keys_open(uuid,uuid)',
		'public.qorpera_claude_login_open_here(uuid,uuid)',
		'public.qorpera_claude_login_is_key(uuid)',
		'public.qorpera_binding_claude_key(uuid)',
		'public.qorpera_claude_key_month_spend(public.qorpera_claude_keys)',
		'public.qorpera_claude_key_hold(uuid)',
		'public.qorpera_claude_key_trouble(uuid)',
		'public.qorpera_claude_key_remaining(uuid)',
		'public.qorpera_member_live_claude_key(uuid,uuid)',
		'public.qorpera_claude_key_ticket(uuid,text,uuid,text)',
		'public.qorpera_claude_key_ticket_stands(public.qorpera_claude_key_tickets)',
		'public.qorpera_end_departed_member_claude_keys()',
		'public.qorpera_refuse_claude_key_cost()',
		'public.qorpera_use_claude_login(uuid,boolean)',
		'public.qorpera_sign_out_claude_login(uuid,uuid,boolean,boolean)',
		'public.qorpera_begin_claude_key_save(uuid,bigint,boolean,boolean,boolean)',
		'public.qorpera_describe_claude_key_ticket(uuid,text,uuid,text)',
		'public.qorpera_complete_claude_key_save(uuid,text,uuid,text,text,text,text,text,boolean)'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
grant execute on function public.qorpera_begin_claude_key_save(uuid, bigint, boolean, boolean, boolean),
	public.qorpera_use_claude_login(uuid, boolean),
	public.qorpera_sign_out_claude_login(uuid, uuid, boolean, boolean) to authenticated;
grant execute on function public.qorpera_describe_claude_key_ticket(uuid, text, uuid, text),
	public.qorpera_complete_claude_key_save(uuid, text, uuid, text, text, text, text, text, boolean) to qorpera_secret_broker;
