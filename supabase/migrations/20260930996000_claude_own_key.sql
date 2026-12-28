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
	if v_live is null and p_replace then
		raise exception 'There is no Claude API key here to replace. Add one with its monthly limit.' using errcode = '55000'; end if;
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
	select key.* into v_last from public.qorpera_claude_keys as key where key.login_id = coalesce(v_old.id, (select login.id
		from public.qorpera_claude_logins as login where login.owner_user_id = v_ticket.owner_user_id
			and login.principal_id = v_ticket.principal_id and login.kind = 'api_key'
		order by login.created_at desc, login.id limit 1))
	for update;
	insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
		envelope_sha256, kind, created_at)
	values (v_ticket.claude_login_id, v_ticket.owner_user_id, v_ticket.principal_id, extensions.gen_random_uuid(), p_key_id,
		v_envelope, p_envelope_sha256, 'api_key', clock_timestamp());
	insert into public.qorpera_claude_keys(login_id, key_hint, monthly_cap_cents, spend_month, month_spend_microusd, checked_at)
	values (v_ticket.claude_login_id, p_key_hint, case when v_old.id is null then v_ticket.monthly_cap_cents else v_last.monthly_cap_cents end,
		coalesce(v_last.spend_month, to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM')),
		coalesce(v_last.month_spend_microusd, 0), case when p_checked then clock_timestamp() end);
	if v_old.id is not null then
		perform public.qorpera_move_claude_login_work(v_old.id, v_ticket.claude_login_id);
		update public.qorpera_claude_logins set status = 'revoked', revoked_at = clock_timestamp(), key_id = null,
			encrypted_envelope = null, envelope_sha256 = null
		where id = v_old.id;
	end if;
	if (case when v_old.id is null then v_ticket.use_now else v_old.in_use end) then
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

create function public.qorpera_member_claude_key_in_use(p_user_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select login.id from public.qorpera_claude_logins as login
	where login.owner_user_id = p_user_id and login.in_use and login.kind = 'api_key' and login.status <> 'revoked'
$$;
create function public.qorpera_member_codes_on_claude(p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_member_default_models as chosen where chosen.user_id = p_user_id
		and chosen.coding_model in ('claude-fable-5-2', 'claude-opus-5-5'))
$$;
create function public.qorpera_claude_same_kind(p_binding_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_logins as chosen
		join public.qorpera_claude_logins as former on former.kind = chosen.kind
			and former.id = public.qorpera_binding_claude_login(p_binding_id)
		where chosen.owner_user_id = p_user_id and chosen.in_use and chosen.status <> 'revoked')
$$;
create function public.qorpera_claude_kinds_differ(p_login_id uuid, p_other_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_logins as login join public.qorpera_claude_logins as other
		on other.id = p_other_login_id and other.kind <> login.kind where login.id = p_login_id)
$$;
create function public.qorpera_claude_key_told(p_login_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('kind', 'api_key', 'keyHint', key.key_hint,
			'holdReason', public.qorpera_claude_key_hold(login.id) -> 'reason')
		from public.qorpera_claude_logins as login join public.qorpera_claude_keys as key on key.login_id = login.id
		where login.id = p_login_id and login.kind = 'api_key' and login.owner_user_id = auth.uid()), '{}'::jsonb)
$$;

alter table public.qorpera_surface_sessions
	add column steered_for_user_id uuid references auth.users(id) on delete set null;
create index qorpera_surface_sessions_steered_for on public.qorpera_surface_sessions(steered_for_user_id)
	where steered_for_user_id is not null;

create function public.qorpera_run_surface_session(p_run_id uuid)
returns public.qorpera_surface_sessions language sql stable security definer set search_path = '' as $$
	select session.* from public.qorpera_wake_occurrences as wake
	join public.qorpera_surface_sessions as session on session.id = case wake.source_kind
		when 'surface-session' then wake.source_id
		when 'surface-escalation' then (select escalation.session_id from public.qorpera_surface_escalations as escalation
			where escalation.id = wake.source_id)
		when 'worker-dispatch' then (select worker.surface_session_id from public.qorpera_runtime_workers as worker
			where worker.id = wake.source_id) end
	where wake.run_id = p_run_id
$$;
create function public.qorpera_run_asked_by(p_run_id uuid)
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v_run uuid := p_run_id; v_user uuid; v_wake public.qorpera_wake_occurrences%rowtype; v_session public.qorpera_surface_sessions;
begin
	select run.requested_by_user_id into v_user from public.qorpera_execution_runs as run where run.id = p_run_id;
	for v_depth in 1 .. 64 loop
		if v_run is null then return v_user; end if;
		select wake.* into v_wake from public.qorpera_wake_occurrences as wake where wake.run_id = v_run;
		if not found then return v_user; end if;
		if v_wake.wake_kind = 'routine' or v_wake.source_kind in ('company-file', 'event', 'human-task', 'code-change',
			'app-unhealthy', 'data-change') or public.qorpera_listener_source(v_wake.source_kind) then return null; end if;
		v_session := public.qorpera_run_surface_session(v_run);
		if v_session.id is not null then
			return case when public.qorpera_surface_turn_asked_by(v_session) = v_user then v_user end; end if;
		v_run := v_wake.parent_run_id;
	end loop;
	return null;
end $$;
create function public.qorpera_surface_turn_asked_by(p_session public.qorpera_surface_sessions)
returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
	return case when p_session.turn_member_initiated is false then p_session.steered_for_user_id
		when p_session.turn_member_initiated then public.qorpera_surface_turn_requester(p_session)
		when p_session.origin_ref ? 'automationId' and p_session.claude_binding_id is null then null
		when not coalesce((p_session.origin_ref ->> 'inPerson')::boolean, true) then null
		when p_session.parent_run_id is null then public.qorpera_surface_turn_requester(p_session)
		else public.qorpera_run_asked_by(p_session.parent_run_id) end;
end $$;
create function public.qorpera_surface_steer_asked_by(p_session public.qorpera_surface_sessions, p_run_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select case when (public.qorpera_run_surface_session(p_run_id)).id = p_session.id
		then public.qorpera_surface_turn_asked_by(p_session) else public.qorpera_run_asked_by(p_run_id) end
$$;
create function public.qorpera_surface_may_spend_claude_key(p_session public.qorpera_surface_sessions, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_surface_turn_asked_by(p_session) = p_user_id, false)
$$;
create function public.qorpera_surface_repair_needs_key(p_change_ids uuid[])
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(count(*) > 0 and count(distinct public.qorpera_claude_binding_owner(session.claude_binding_id)) = 1
		and bool_and(session.claude_binding_id is not null)
		and public.qorpera_binding_claude_key((array_agg(session.claude_binding_id order by change.created_at desc, change.seq desc))[1])
			is not null, false)
	from public.qorpera_surface_changes as change
	join public.qorpera_surface_sessions as session on session.id = change.session_id
	where change.id = any(p_change_ids)
$$;
create function public.qorpera_coding_claude_key_problem(p_profile_id uuid, p_owner_user_id uuid, p_run_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select case when not public.qorpera_member_codes_on_claude(p_owner_user_id) then format('Claude Code would run on %1$s''s own '
			|| 'Anthropic API key, which bills them. It does that only when %1$s has chosen Claude for Coding & working in Settings, '
			|| 'Default models: ask them, or go on without Claude Code.', named.name)
		when p_run_id is not null and public.qorpera_run_asked_by(p_run_id) is distinct from p_owner_user_id then format('This work did '
			|| 'not start with something %1$s asked for, and %1$s''s own Anthropic API key pays only for that: go on without Claude Code.',
			named.name) end
	from (select public.qorpera_claude_worker_member_name(p_profile_id, p_owner_user_id) as name) as named
	where public.qorpera_member_claude_key_in_use(p_owner_user_id) is not null
$$;

do $$
declare v_target regprocedure;
begin
	select fn.oid into strict v_target from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
		and fn.proname = 'qorpera_native_surface_steer_session';
	execute replace(pg_get_functiondef(v_target), 'turn_member_initiated = false,',
		'turn_member_initiated = false, steered_for_user_id = public.qorpera_surface_steer_asked_by(v_session, p_run_id),');
end $$;

create function pg_temp.cok_arguments(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_name name; v_new regprocedure;
begin
	if (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> 1 then
		raise exception '20260930996000 arguments differ in %', p_target; end if;
	select fn.proname into v_name from pg_proc as fn where fn.oid = p_target;
	execute format('drop function %s', p_target);
	execute replace(v_definition, p_old, p_new);
	select fn.oid::regprocedure into strict v_new from pg_proc as fn
	where fn.pronamespace = 'public'::regnamespace and fn.proname = v_name;
	execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_new);
end $$;
select pg_temp.cok_arguments('public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean)'::regprocedure,
	'p_require_preferred boolean DEFAULT false)', 'p_require_preferred boolean DEFAULT false, p_may_spend_key boolean DEFAULT false)');
select pg_temp.cok_arguments('public.qorpera_routine_claude_unpaid(text)'::regprocedure, '(p_then text)', '(p_then text, p_binding_id uuid)');
drop function pg_temp.cok_arguments(regprocedure, text, text);
create or replace function public.qorpera_routine_claude_unpaid(p_then text, p_binding_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select case when not public.qorpera_active_bundle_claude_engine()
			or (public.qorpera_binding_claude_key(p_binding_id) is not null and not public.qorpera_active_bundle_claude_keys())
		then 'Claude can''t pay for routines here right now; choose another login for it in the agent''s Routines, or pause it'
		when public.qorpera_binding_claude_key(p_binding_id) is not null
		then 'the Anthropic API key this routine runs on cannot pay for it; add a new key in Settings or choose another login for it '
			|| 'in the agent''s Routines, then ' || p_then
		else 'your Claude login cannot pay for this routine right now; sign in to Claude in Settings, then ' || p_then end
$$;

select pg_temp.cok_replace('public.qorpera_claude_worker_member_problem(uuid,uuid)'::regprocedure,
	'v_member uuid; v_name text;', 'v_member uuid; v_name text; v_key public.qorpera_claude_logins%rowtype;');
select pg_temp.cok_replace('public.qorpera_answer_surface_automation_offer(uuid,boolean)'::regprocedure,
	$old$	v_claude uuid;
$old$, $new$	v_claude uuid; v_off boolean := false;
$new$);
select pg_temp.cok_replace('public.qorpera_offer_surface_automation(uuid,uuid)'::regprocedure,
	$old$	v_claude uuid;
$old$, $new$	v_claude uuid; v_off boolean := false;
$new$);
select pg_temp.cok_replace(picker.target::regprocedure, picker.old, picker.new) from (values
	('public.qorpera_company_state_routine_rules(uuid,uuid,jsonb,text,jsonb,boolean)', $old$qorpera_routine_claude_unpaid('save again')$old$,
		$new$qorpera_routine_claude_unpaid('save again', v_version.sponsor_binding_id)$new$),
	('public.qorpera_folder_structured_decide(uuid,jsonb,uuid,integer,jsonb,text,text)',
		$old$qorpera_routine_claude_unpaid('move it again')$old$, $new$qorpera_routine_claude_unpaid('move it again', cv.sponsor_binding_id)$new$),
	('public.qorpera_coding_claude_login(uuid,uuid)', $old$		and login.in_use
$old$, $new$		and login.in_use
		and (login.kind = 'plan' or public.qorpera_member_codes_on_claude(p_owner_user_id))
$new$),
	('public.qorpera_claude_worker_login(uuid,uuid)', $old$	if v_login is null then$old$,
		$new$	if public.qorpera_claude_login_is_key(v_login) and not public.qorpera_member_codes_on_claude(p_member_user_id) then
		raise exception '%', public.qorpera_coding_claude_key_problem(p_profile_id, p_member_user_id, null) using errcode = '55000'; end if;
	if v_login is null then$new$),
	('public.qorpera_claude_worker_member_problem(uuid,uuid)', $old$	if not exists (select 1 from public.qorpera_claude_sign_in_members allowed$old$,
		$new$	select login.* into v_key from public.qorpera_claude_logins as login where login.owner_user_id = v_member
		and login.kind = 'api_key' and login.status <> 'revoked'
		and login.id = coalesce(public.qorpera_binding_claude_login(v_run.sponsor_binding_id),
			public.qorpera_member_claude_key_in_use(v_member));
	if v_key.id is not null then
		if not public.qorpera_claude_login_open_here(v_key.id, p_profile_id) then
			return 'Claude Code is not open in this company yet: dispatch this worker without Claude Code'; end if;
		if v_key.status <> 'active' then
			return format('%1$s''s own Anthropic API key no longer works. Ask %1$s to add a new one in Settings, '
				|| 'or dispatch this worker without Claude Code.', v_name); end if;
		return case when public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
			then public.qorpera_coding_claude_key_problem(p_profile_id, v_member, v_run.id) end;
	end if;
	if not exists (select 1 from public.qorpera_claude_sign_in_members allowed$new$),
	('public.qorpera_claude_worker_fall_back(jsonb,text,jsonb)', $old$		or not v_worker.harness_default or$old$,
		$new$		or public.qorpera_claude_login_is_key(v_worker.claude_login_id)
		or not v_worker.harness_default or$new$),
	('public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)', $old$			elsif v_species = 'coding' and v_request ->> 'harness' = 'codex'
$old$, $new$			elsif v_species = 'coding' and v_request ->> 'harness' = 'claude-code'
				and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
				and public.qorpera_coding_claude_key_problem(p_profile_id, (p_actor ->> 'requesterUserId')::uuid, v_run.id) is not null then
				v_problem := public.qorpera_coding_claude_key_problem(p_profile_id, (p_actor ->> 'requesterUserId')::uuid, v_run.id);
			elsif v_species = 'coding' and v_request ->> 'harness' = 'codex'
				and public.qorpera_coding_claude_key_problem(p_profile_id, (p_actor ->> 'requesterUserId')::uuid, v_run.id) is null
$new$),
	('public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)', $old$			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null
$old$, $new$			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code'
				and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
				and public.qorpera_coding_claude_key_problem(p_profile_id, v_worker.owner_user_id, v_run.id) is not null then
				v_problem := public.qorpera_coding_claude_key_problem(p_profile_id, v_worker.owner_user_id, v_run.id);
			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null
$new$),
	('public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean,boolean)',
		$old$	v_default := public.qorpera_member_coding_default(p_profile_id, p_owner_user_id);
$old$, $new$	v_default := public.qorpera_member_coding_default(p_profile_id, p_owner_user_id);
	if v_default ->> 'harness' = 'claude-code' and p_may_spend_key is not true
		and public.qorpera_member_claude_key_in_use(p_owner_user_id) is not null then
		v_default := v_default || '{"harness":"codex","model":"gpt-6.3-astra","explicit":false}'; end if;
$new$),
	('public.qorpera_surface_resolve_coding_sponsor(uuid,uuid,uuid,boolean,text,boolean,boolean)',
		$old$			v_claude_login := public.qorpera_coding_claude_login(p_profile_id, p_owner_user_id);
$old$, $new$			v_claude_login := public.qorpera_coding_claude_login(p_profile_id, p_owner_user_id);
			if p_may_spend_key is not true and public.qorpera_claude_login_is_key(v_claude_login) then v_claude_login := null; end if;
$new$),
	('public.qorpera_surface_enqueue_session_run(uuid,uuid)', $old$				v_coding_session.harness,
				v_worker.id is not null
			);$old$, $new$				v_coding_session.harness,
				v_worker.id is not null,
				public.qorpera_surface_may_spend_claude_key(v_session, v_requester)
			);$new$),
	('public.qorpera_reply_surface_session(uuid,text,boolean,uuid,text)', $old$			v_session.worker_id is not null
		) ->> 'status'$old$, $new$			v_session.worker_id is not null, true
		) ->> 'status'$new$),
	('public.qorpera_surface_member_can_pay(public.qorpera_surfaces,uuid)', 'limit 1), p_user_id, true);',
		'limit 1), p_user_id, true, p_may_spend_key => true);'),
	('public.qorpera_member_interface_payer(uuid,uuid)', $old$login.in_use and login.status = 'needs_sign_in')$old$,
		$new$login.in_use and login.status = 'needs_sign_in' and login.kind = 'plan')$new$),
	('public.qorpera_member_routine_first_payer(uuid,uuid,uuid)', $old$		or not exists (select 1 from public.qorpera_company_state_routine_payer(p_profile_id, p_user_id, null));$old$,
		$new$		or (public.qorpera_member_claude_key_in_use(p_user_id) is null
			and not exists (select 1 from public.qorpera_company_state_routine_payer(p_profile_id, p_user_id, null)));$new$),
	('public.qorpera_surface_automation_claude_binding(public.qorpera_surface_automations)',
		$old$	v_binding := (public.qorpera_member_claude_selection($old$,
		$new$	if not public.qorpera_claude_same_kind(p_automation.claude_binding_id, p_automation.owner_user_id) then return null; end if;
	v_binding := (public.qorpera_member_claude_selection($new$),
	('public.qorpera_company_state_routine_payer(uuid,uuid,uuid)',
		'from public.qorpera_member_claude_linked_binding(p_profile_id, p_user_id) as linked;',
		'from public.qorpera_member_claude_linked_binding(p_profile_id, p_user_id) as linked
				where public.qorpera_claude_same_kind(p_prefer_binding, p_user_id);'),
	('public.qorpera_claude_binding_for_owner(uuid,uuid,uuid)', $old$	v_binding := (public.qorpera_member_claude_selection($old$,
		$new$	if not public.qorpera_claude_same_kind(p_binding_id, p_owner_user_id) then
		perform public.qorpera_refuse_claude_unavailable(); end if;
	v_binding := (public.qorpera_member_claude_selection($new$),
	('public.qorpera_resolve_failed_execution_run(uuid,text)', $old$			v_payer := public.qorpera_member_claude_selection($old$,
		$new$			if not public.qorpera_claude_same_kind(v_request.sponsor_binding_id, v_request.requested_by_user_id) then
				perform public.qorpera_refuse_claude_unavailable(); end if;
			v_payer := public.qorpera_member_claude_selection($new$),
	('public.qorpera_answer_surface_automation_offer(uuid,boolean)', $old$			if v_row.target_surface_slug is not null then$old$,
		$new$			v_off := v_row.target_surface_slug is not null and public.qorpera_member_codes_on_claude(v_offer.to_user_id)
				and public.qorpera_member_claude_key_in_use(v_offer.to_user_id) is not null;
			if public.qorpera_member_claude_key_in_use(v_offer.to_user_id) is not null then
				v_claude := null;
			elsif v_row.target_surface_slug is not null then$new$),
	('public.qorpera_answer_surface_automation_offer(uuid,boolean)', $old$				status = case
$old$, $new$				enabled = enabled and not v_off, next_run_at = case when not v_off then next_run_at end,
				status = case when v_off then 'paused'
$new$),
	('public.qorpera_offer_surface_automation(uuid,uuid)', $old$		if v_row.target_surface_slug is not null then
$old$, $new$		v_off := v_row.target_surface_slug is not null and public.qorpera_member_codes_on_claude(v_actor)
			and public.qorpera_member_claude_key_in_use(v_actor) is not null;
		if v_row.target_surface_slug is not null and not v_off then
$new$),
	('public.qorpera_offer_surface_automation(uuid,uuid)', 'claude_effort = null, status = case
', $new$claude_effort = null,
			enabled = enabled and not v_off, next_run_at = case when not v_off then next_run_at end, status = case
				when v_off then 'paused'
$new$),
	('public.qorpera_toggle_automation(uuid,boolean)', $old$		update public.qorpera_surface_automations
		set
$old$, $new$		if v_auto.claude_binding_id is null and coalesce(p_enabled, false) and v_auto.target_surface_slug is not null
			and v_user = v_auto.owner_user_id and public.qorpera_member_codes_on_claude(v_user)
			and public.qorpera_member_claude_key_in_use(v_user) is not null then
			v_auto.claude_binding_id := public.qorpera_member_interface_payer(v_auto.profile_id, v_user);
		end if;
		update public.qorpera_surface_automations
		set
$new$),
	('public.qorpera_update_surface_automation(uuid,text,text,text,text,boolean)',
		$old$v_target is not null and v_user = v_row.owner_user_id then$old$,
		$new$v_target is not null and v_user = v_row.owner_user_id
		and public.qorpera_member_claude_key_in_use(v_user) is null then$new$),
	('public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)',
		$old$	v_result := public.qorpera_service_manage_surface_automation($old$,
		$new$	if p_enabled and not v_row.enabled and public.qorpera_binding_claude_key(v_row.claude_binding_id) is not null then
		raise exception 'This automation runs on its owner''s own API key. Ask them to switch it on.' using errcode = '55000'; end if;
	v_result := public.qorpera_service_manage_surface_automation($new$),
	('public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)',
		$old$	if v_payer is not null and (p_action = 'create' or v_row.id is not null) then$old$,
		$new$	if v_payer is not null and (p_action = 'create' or v_row.id is not null) and not public.qorpera_claude_kinds_differ(
		public.qorpera_binding_claude_login(v_row.claude_binding_id), public.qorpera_binding_claude_login((v_payer ->> 'binding')::uuid)) then$new$),
	('public.qorpera_interface_mission_payer_matches(uuid,uuid,jsonb)',
		$old$		or public.qorpera_claude_binding_owner(v_binding) is distinct from (p_payer ->> 'owner')::uuid then$old$,
		$new$		or public.qorpera_claude_binding_owner(v_binding) is distinct from (p_payer ->> 'owner')::uuid
		or public.qorpera_claude_kinds_differ(public.qorpera_binding_claude_login(v_binding),
			public.qorpera_binding_claude_login((p_payer ->> 'binding')::uuid)) then$new$),
	('public.qorpera_surface_steer_payer(uuid,uuid,uuid)', $old$	if v_binding is null then
		raise$old$, $new$	if v_binding is null or public.qorpera_claude_kinds_differ(public.qorpera_binding_claude_login(v_binding),
		public.qorpera_binding_claude_login((v_payer ->> 'binding')::uuid)) then
		raise$new$),
	('public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)', $old$			and (public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)
				<> (public.qorpera_binding_claude_login(v_worker.owner_sponsor_binding_id) is null) then$old$,
		$new$			and ((public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)
				<> (public.qorpera_binding_claude_login(v_worker.owner_sponsor_binding_id) is null)
				or v_worker.harness = 'claude-code' and public.qorpera_claude_kinds_differ(public.qorpera_claude_worker_login_now(v_worker),
					coalesce(public.qorpera_binding_claude_login(v_run.sponsor_binding_id),
						public.qorpera_coding_claude_login(p_profile_id, v_worker.owner_user_id)))) then$new$),
	('public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)',
		$old$		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) is distinct from 'coding'
$old$, $new$		elsif v_action = 'followup' and v_worker.species = 'in-house' and v_worker.harness = 'claude-code'
			and v_worker.requested_by_user_id is not distinct from (p_actor ->> 'requesterUserId')::uuid
			and public.qorpera_claude_kinds_differ(public.qorpera_claude_login_now(v_worker.claude_login_id),
				coalesce(public.qorpera_binding_claude_login(v_run.sponsor_binding_id), (select login.id
					from public.qorpera_claude_logins as login where login.owner_user_id = v_worker.requested_by_user_id
						and login.in_use and login.status <> 'revoked'))) then
			v_problem := 'This worker runs on another Claude account than this work would: dispatch a new worker for it';
		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) is distinct from 'coding'
$new$),
	('public.qorpera_surface_enqueue_session_run(uuid,uuid)', $old$		elsif v_coding_session.worker_id is not null and v_coding_session.harness <> 'claude-code' then$old$,
		$new$			if v_worker.harness = 'claude-code' and v_coding_sponsor ->> 'status' = 'ok' and exists (select 1
				from public.qorpera_claude_logins as former where former.id = public.qorpera_claude_worker_login_now(v_worker)
					and former.owner_user_id = v_requester and public.qorpera_claude_kinds_differ(former.id,
						(v_coding_sponsor ->> 'claudeLoginId')::uuid)) then
				select v_coding_sponsor || case when former.status = 'active' and public.qorpera_claude_login_open_here(former.id,
						v_session.profile_id) and (former.kind = 'plan' or public.qorpera_surface_may_spend_claude_key(v_session, v_requester))
					then jsonb_build_object('claudeLoginId', former.id) else '{"status":"no_sponsor"}'::jsonb end
				into v_coding_sponsor
				from public.qorpera_claude_logins as former where former.id = public.qorpera_claude_worker_login_now(v_worker);
			end if;
		elsif v_coding_session.worker_id is not null and v_coding_session.harness <> 'claude-code' then$new$),
	('public.qorpera_retry_room_delivery('||(select split_part(fn.oid::regprocedure::text, '(', 2) from pg_proc as fn
			where fn.pronamespace = 'public'::regnamespace and fn.proname = 'qorpera_retry_room_delivery'),
		$old$		public.qorpera_input_card_run(v_wake.source_id)) as payer;
$old$, $new$		public.qorpera_input_card_run(v_wake.source_id)) as payer;
	if public.qorpera_claude_kinds_differ(public.qorpera_binding_claude_login(v_wake.sponsor_binding_id),
		public.qorpera_binding_claude_login(p_sponsor_binding_id)) then
		select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
		from public.qorpera_claude_coding_payer(v_run.profile_id, v_user, v_wake.sponsor_binding_id) as payer;
		if p_sponsor_binding_id is null then perform public.qorpera_refuse_claude_unavailable(); end if;
	end if;
$new$),
	('public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)', $old$	return v_result;
$old$, $new$	if p_action = 'create' and public.qorpera_binding_claude_key((v_payer ->> 'binding')::uuid) is not null then
		update public.qorpera_surface_automations set enabled = false, status = 'paused', next_run_at = null,
			claude_binding_id = case when target_surface_slug is null then claude_binding_id end,
			claude_model = case when target_surface_slug is null then claude_model end,
			claude_effort = case when target_surface_slug is null then claude_effort end
		where id = (v_result ->> 'id')::uuid and profile_id = p_profile_id;
		v_result := v_result || '{"enabled":false,"status":"paused"}';
	end if;
	return v_result;
$new$),
	('public.qorpera_surface_repair_payer(uuid,uuid[],uuid,boolean)', $old$			return v_newest;
$old$, $new$			if public.qorpera_binding_claude_key(v_newest) is not null then
				raise exception 'These changes were made on a member''s own Claude account. Combine them yourself to go on.'
					using errcode = 'QSR01'; end if;
			return v_newest;
$new$),
	('public.qorpera_surface_note_unpaid_repair(uuid[])', $old$	v_note constant text := 'These changes overlap and are paid for by different accounts, so nothing combines them by itself. '
		|| 'Combine them yourself to go on.';$old$, $new$	v_note constant text := case when public.qorpera_surface_repair_needs_key(p_change_ids)
		then 'These changes overlap and were made on a member''s own Claude account, so nothing combines them by itself. '
		else 'These changes overlap and are paid for by different accounts, so nothing combines them by itself. ' end
		|| 'Combine them yourself to go on.';$new$),
	('public.qorpera_surface_hold_unpaid_repair(uuid,uuid[],text[])',
		$old$		'These changes are paid for by different accounts. Combine them yourself to go on.')$old$,
		$new$		case when public.qorpera_surface_repair_needs_key(p_change_ids)
			then 'These changes were made on a member''s own Claude account. Combine them yourself to go on.'
			else 'These changes are paid for by different accounts. Combine them yourself to go on.' end)$new$),
	('public.qorpera_get_member_default_models(uuid)', $old$		when v_claude then 'claude-opus-5-5'$old$,
		$new$		when v_claude and public.qorpera_member_claude_key_in_use(v_user) is null then 'claude-opus-5-5'$new$),
	('public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
		$old$		where held.owner_user_id = v_identity.owner_user_id and held.status <> 'revoked'
			and held.principal_id$old$, $new$		where held.owner_user_id = v_identity.owner_user_id and held.status <> 'revoked' and held.kind = 'plan'
			and held.principal_id$new$),
	('public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
		'where owner_user_id = v_identity.owner_user_id and id <> p_claude_login_id
',
		$new$where owner_user_id = v_identity.owner_user_id and id <> p_claude_login_id and kind = 'plan'
$new$),
	('public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
		$old$and in_use and status = 'needs_sign_in' and id <> p_claude_login_id;$old$,
		$new$and in_use and status = 'needs_sign_in' and id <> p_claude_login_id
			and kind = 'plan';$new$),
	('public.qorpera_end_unrenewed_claude_logins()',
		$old$					where claude.owner_user_id = v_due.owner_user_id and claude.status = 'active'
$old$, $new$					where claude.owner_user_id = v_due.owner_user_id and claude.status = 'active'
						and claude.kind = (select ended.kind from public.qorpera_claude_logins as ended where ended.id = v_due.id)
$new$),
	('public.qorpera_release_claude_login_renewal(uuid,text,uuid,uuid,text)',
		$old$where other.owner_user_id = v_login.owner_user_id and other.status = 'active');$old$,
		$new$where other.owner_user_id = v_login.owner_user_id and other.status = 'active'
					and other.kind = v_login.kind);$new$),
	('public.qorpera_release_claude_login_renewal(uuid,text,uuid,uuid,text)',
		$old$and claude.status = 'active' and claude.id <> v_login.id
$old$, $new$and claude.status = 'active' and claude.id <> v_login.id
					and claude.kind = v_login.kind
$new$),
	('public.qorpera_take_claude_login_renewal(uuid,text,uuid,text)',
		$old$	where login.id = p_claude_login_id and login.principal_id = v_principal.id and login.status = 'active'
$old$, $new$	where login.id = p_claude_login_id and login.principal_id = v_principal.id and login.status = 'active' and login.kind = 'plan'
$new$),
	('public.qorpera_take_idle_claude_login_renewal(uuid,text)',
		$old$		where login.principal_id = v_principal.id and login.status = 'active'
$old$, $new$		where login.principal_id = v_principal.id and login.status = 'active' and login.kind = 'plan'
$new$),
	('public.qorpera_seal_claude_login_back(uuid,text,jsonb,uuid,bigint,text,text,text,text)',
		$old$	if v_login.id is distinct from p_claude_login_id then$old$, $new$	if v_login.id is distinct from p_claude_login_id or v_login.kind <> 'plan' then$new$),
	('public.qorpera_claude_login_opened(uuid,text,jsonb,boolean)', $old$	v_refusal := $old$,
		$new$	if v_login.kind = 'api_key' and not p_at_work then
		raise exception 'Claude login is unavailable to this run' using errcode = '42501'; end if;
	v_refusal := $new$),
	('public.qorpera_begin_claude_login_read(uuid,uuid,uuid,text,boolean,text)',
		$old$claude.owner_user_id = auth.uid() and claude.status = 'active'
$old$, $new$claude.owner_user_id = auth.uid() and claude.status = 'active' and claude.kind = 'plan'
$new$),
	('public.qorpera_claude_login_read_request(uuid,text,uuid,text,boolean)', $old$	if v_login.id is null or v_login.status <> 'active' or$old$,
		$new$	if v_login.id is null or v_login.status <> 'active' or v_login.kind <> 'plan' or$new$),
	('public.qorpera_claude_login_readable(uuid,uuid)', $old$			where claude.owner_user_id = p_user_id and claude.status = 'active'
$old$, $new$			where claude.owner_user_id = p_user_id and claude.status = 'active' and claude.kind = 'plan'
$new$),
	('public.qorpera_close_claude_notices()', $old$notice.subject ? 'automationId' and public.qorpera_active_bundle_claude_engine()$old$,
		$new$notice.subject ? 'automationId' and public.qorpera_claude_binding_state(notice.profile_id,
					automation.claude_binding_id) ->> 'state' <> 'off'$new$),
	('public.qorpera_close_claude_notices()', $old$login.in_use and login.status = 'active')))$old$,
		$new$login.in_use and login.status = 'active')
							and public.qorpera_claude_same_kind(automation.claude_binding_id, automation.owner_user_id)))$new$),
	('public.qorpera_member_claude_state(uuid,uuid)', $old$		'resetsAt', v_resets);$old$,
		$new$		'resetsAt', v_resets) || case when v_state <> 'none' then public.qorpera_claude_key_told(v_login.id) else '{}'::jsonb end;$new$),
	('public.qorpera_claude_binding_json(uuid,uuid,uuid)', $old$member.user_id = (v_paid ->> 'owner')::uuid));$old$,
		$new$member.user_id = (v_paid ->> 'owner')::uuid))
		|| public.qorpera_claude_key_told((v_paid ->> 'login')::uuid);$new$),
	('public.qorpera_member_routine_payer(uuid)', $old$'email', v_login.provider_account_email, 'resetsAt', v_paid -> 'resetsAt') end);$old$,
		$new$'email', v_login.provider_account_email, 'resetsAt', v_paid -> 'resetsAt')
			|| public.qorpera_claude_key_told(v_login.id) end);$new$),
	('public.qorpera_run_provider_json(public.qorpera_execution_runs)', $old$				and sponsor.sponsor_kind = 'member_connection'), false))$old$,
		$new$				and sponsor.sponsor_kind = 'member_connection'), false))
		|| public.qorpera_claude_key_told(public.qorpera_binding_claude_login(p_run.sponsor_binding_id))$new$),
	('public.qorpera_coding_session_view(public.qorpera_coding_sessions,public.qorpera_runtime_workers)',
		$old$				and demand.suspended_at is null))$old$, $new$				and demand.suspended_at is null))
		|| case when p_worker.harness = 'claude-code' then coalesce((select told.key || jsonb_build_object('holdUntil',
				public.qorpera_claude_key_hold(told.login) -> 'until')
			from (select worked.login, public.qorpera_claude_key_told(worked.login) as key
				from (select public.qorpera_claude_worker_login_now(p_worker) as login) as worked) as told
			where told.key <> '{}'::jsonb), '{}'::jsonb) else '{}'::jsonb end$new$),
	('public.qorpera_redact_webhook_secrets(text)', $old$	if strpos(v_text, 'whsec') > 0 then$old$, $new$	if strpos(v_text, 'sk') > 0 and strpos(v_text, 'ant') > 0 then
		v_text := regexp_replace(v_text, 'sk(?:-|%2[Dd]|\\{1,2}u002[Dd])ant(?:-|%2[Dd]|\\{1,2}u002[Dd])(?:api|admin|oat|ort)'
			|| '(?:[0-9]{2,4}(?:-|%2[Dd]|\\{1,2}u002[Dd])|(?:-|%2[Dd]|\\{1,2}u002[Dd])(?=[a-z0-9_-]{0,64}[A-Z]))'
			|| '(?:[A-Za-z0-9_-]|%2[Dd]|%5[Ff]|\\{1,2}u00(?:2[Dd]|5[Ff])){16,}', 'sk-ant-[REDACTED]', 'g');
	end if;
	if strpos(v_text, 'whsec') > 0 then$new$)
) as picker(target, old, new);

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
		'public.qorpera_member_claude_key_in_use(uuid)',
		'public.qorpera_member_codes_on_claude(uuid)',
		'public.qorpera_claude_same_kind(uuid,uuid)',
		'public.qorpera_claude_kinds_differ(uuid,uuid)',
		'public.qorpera_claude_key_told(uuid)',
		'public.qorpera_run_surface_session(uuid)',
		'public.qorpera_run_asked_by(uuid)',
		'public.qorpera_surface_turn_asked_by(public.qorpera_surface_sessions)',
		'public.qorpera_surface_steer_asked_by(public.qorpera_surface_sessions,uuid)',
		'public.qorpera_surface_repair_needs_key(uuid[])',
		'public.qorpera_surface_may_spend_claude_key(public.qorpera_surface_sessions,uuid)',
		'public.qorpera_coding_claude_key_problem(uuid,uuid,uuid)',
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
