set local lock_timeout = '3s';

create table public.qorpera_claude_year_key_settings (
	singleton boolean primary key default true check (singleton),
	enabled boolean not null default false,
	updated_at timestamptz not null default clock_timestamp()
);
insert into public.qorpera_claude_year_key_settings default values;
alter table public.qorpera_claude_year_key_settings enable row level security;
revoke all on public.qorpera_claude_year_key_settings from public, anon, authenticated, service_role;
comment on table public.qorpera_claude_year_key_settings is
	'20261001514000: whether a new Claude sign-in makes a key that lasts a year (Claude Code''s own setup-token) instead of a '
	'login that is renewed every few hours. Off until an operator turns it on; keys already made go on working when it is off.';

-- WHY: a sign-in that completes locks its session before the login, so the tables are altered in that order too.
alter table public.qorpera_native_provider_login_sessions
	add column claude_year_key boolean not null default false,
	add column follows_claude_login_id uuid,
	add constraint qorpera_login_sessions_claude_year_key check (case when claude_year_key then model_login_kind = 'claude'
		else follows_claude_login_id is null end);

alter table public.qorpera_claude_logins
	add column valid_until timestamptz,
	add column end_told_days smallint,
	add column other_account_at timestamptz,
	drop constraint qorpera_claude_logins_check,
	add constraint qorpera_claude_logins_check check ((status = 'active' or (status = 'needs_sign_in' and key_id is not null))
		= (encrypted_envelope is not null and envelope_sha256 is not null and key_id is not null and revoked_at is null)),
	drop constraint qorpera_claude_logins_needs_sign_in,
	-- WHY: Claude can refuse a good key for a while, so a year key it refused twice stays sealed until the login ends.
	add constraint qorpera_claude_logins_needs_sign_in check (status <> 'needs_sign_in' or (needs_sign_in_at is not null
		and revoked_at is null and num_nonnulls(key_id, encrypted_envelope, envelope_sha256)
			= case when valid_until is not null and key_id is not null then 3 else 0 end)),
	add constraint qorpera_claude_logins_year_key check (valid_until is null or (kind = 'plan' and renewal_token is null)),
	add constraint qorpera_claude_logins_year_key_only check (valid_until is not null or (end_told_days is null and other_account_at is null));
create index qorpera_claude_logins_year_keys on public.qorpera_claude_logins(valid_until)
	where valid_until is not null and status = 'active';
comment on column public.qorpera_claude_logins.valid_until is
	'20261001514000: set for a plan login held as a year-long key, and the day it ends. Such a login is never checked, renewed or locked.';
comment on column public.qorpera_claude_logins.other_account_at is
	'20261001514000: when the first usage read on a year key did not fit the login it replaced. It may be of another account, so it lost that login''s name.';

create function public.qorpera_claude_year_keys_enabled()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select settings.enabled from public.qorpera_claude_year_key_settings as settings), false)
$$;

create function public.qorpera_ask_claude_year_key(p_profile_id uuid, p_login_id uuid, p_follows_login_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null
		or not public.qorpera_claude_year_keys_enabled()
		or not public.qorpera_claude_sign_in_open(p_profile_id, auth.uid())
		or (p_follows_login_id is not null and not exists (select 1 from public.qorpera_claude_logins as login
			where login.id = p_follows_login_id and login.owner_user_id = auth.uid() and login.status <> 'revoked'
				and login.kind = 'plan' and login.principal_id = public.qorpera_company_account_vault(p_profile_id))) then
		raise exception 'A year-long Claude key is not available here' using errcode = '42501'; end if;
	update public.qorpera_native_provider_login_sessions as session
	set claude_year_key = true, follows_claude_login_id = p_follows_login_id
	where session.id = p_login_id and session.profile_id = p_profile_id and session.requested_by_user_id = auth.uid()
		and session.model_login_kind = 'claude' and session.status = 'pending' and session.expires_at > statement_timestamp()
		and (not session.claude_year_key or session.follows_claude_login_id is not distinct from p_follows_login_id);
	if not found then
		raise exception 'This Claude sign-in cannot make a year-long key' using errcode = '55000'; end if;
	return jsonb_build_object('schema', 'qorpera.claude-year-key-asked/v1', 'loginId', p_login_id);
end $$;

create function public.qorpera_note_claude_year_key_refused(p_login_id uuid, p_began_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_login public.qorpera_claude_logins%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	-- WHY: the run's rows are locked already and others take the login first, so a busy login is left to the next refusal.
	select login.* into v_login from public.qorpera_claude_logins as login
	where login.id = p_login_id and login.valid_until is not null and login.status = 'active' and login.created_at <= p_began_at
	for no key update skip locked;
	if v_login.id is null then return; end if;
	-- WHY: a good run takes a refusal back only when it told of the plan's use, so an old refusal must not count for ever.
	if v_login.refused_at is null or v_login.refused_at <= v_now - interval '3 days' then
		update public.qorpera_claude_logins set refused_version = version, refused_at = v_now where id = v_login.id;
	elsif p_began_at >= v_login.refused_at + interval '30 minutes' then
		update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = v_now where id = v_login.id;
	end if;
end $$;

create function public.qorpera_claude_year_key_doubted(p_login public.qorpera_claude_logins, p_at timestamptz)
returns boolean language sql immutable set search_path = '' as $$
	select p_login.valid_until is not null and p_login.key_id is not null
		and coalesce(p_login.status = 'needs_sign_in' or p_login.refused_at > p_at - interval '3 days', false)
$$;
comment on function public.qorpera_claude_year_key_doubted(public.qorpera_claude_logins, timestamptz) is
	'20261001514000: whether Claude refused this year key and has not answered it since: once in the last three days, or twice, '
	'when the login needs a sign-in and its key still lies sealed. Such a key is asked again, and an answer puts it back.';

create function public.qorpera_claude_year_key_answered(p_login_id uuid, p_usage jsonb, p_refused boolean, p_asked_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_login public.qorpera_claude_logins%rowtype;
begin
	if p_refused then perform public.qorpera_note_claude_year_key_refused(p_login_id, p_asked_at); return; end if;
	select login.* into v_login from public.qorpera_claude_logins as login where login.id = p_login_id
		and login.valid_until is not null and login.key_id is not null and login.refused_at < (p_usage ->> 'observedAt')::timestamptz
	for update;
	if v_login.id is null then return; end if;
	update public.qorpera_claude_logins set refused_version = null, refused_at = null, status = 'active', needs_sign_in_at = null,
		end_told_days = case when v_login.status = 'active' then end_told_days end where id = v_login.id;
	if v_login.status = 'needs_sign_in' then perform public.qorpera_release_claude_paused_runs(v_login.id, true); end if;
end $$;

create function public.qorpera_reckon_plan_rooms_again(p_login_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_now timestamptz := clock_timestamp();
	v_hour timestamptz := date_trunc('hour', v_now);
begin
	-- WHY: who sets a share holds this lock and then needs the login's row, which the caller holds, so nobody waits here.
	if not pg_try_advisory_xact_lock(hashtextextended('qorpera.plan_shares:' || p_login_id::text, 0)) then return; end if;
	-- WHY: without this hour's room the step goes from the one before it, so places still move by at most one an hour. Only
	-- a share its owner set in this hour went straight to its places, and does so again.
	delete from public.qorpera_plan_rooms as room using public.qorpera_plan_shares as share
	where share.id = room.share_id and share.login_id = p_login_id and room.hour = v_hour;
	perform public.qorpera_step_plan_rooms(p_login_id, v_now);
	perform public.qorpera_step_plan_rooms(p_login_id, v_now, share.id)
	from public.qorpera_plan_shares_standing(p_login_id) as share where share.updated_at >= v_hour;
exception when others then
	raise warning 'The rooms on Claude login % were not reckoned again: %', p_login_id, sqlerrm;
end $$;

create function public.qorpera_plan_reading_serves(p_share public.qorpera_plan_shares, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select not exists (select 1 from public.qorpera_claude_logins as login
			where login.id = p_share.claude_login_id and login.valid_until is not null
				and not public.qorpera_claude_year_key_doubted(login, p_at))
		or exists (select 1 from public.qorpera_fill_places_companies as company
			join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
				and pulse.target_surface_slug is null and pulse.enabled and pulse.owner_user_id = p_share.owner_user_id
			cross join lateral public.qorpera_fill_places_pace(company.profile_id) as pace
			where company.profile_id = p_share.profile_id
				-- WHY: all_plans comes with 20261001515000, which may be applied before this migration or after it.
				and (coalesce((to_jsonb(company) ->> 'all_plans')::boolean, false)
					or public.qorpera_binding_plan(pulse.claude_binding_id) = p_share.claude_login_id)
				and p_at >= pace.retry_from and not public.qorpera_company_at_zero(company.profile_id, p_at)
				and ((p_at >= coalesce(pulse.last_run_at, '-infinity') + pace.look_wait
						and not public.qorpera_surface_automation_waits(pulse.id))
					or exists (select 1 from public.qorpera_surface_sessions as session
						where session.profile_id = company.profile_id and session.state = 'queued' and session.claude_binding_id is not null
							and public.qorpera_company_started_turn(session) and (session.worker_id is not null
								or public.qorpera_surface_finished_waiting(session.surface_id) < company.finished_limit))))
$$;
comment on function public.qorpera_plan_reading_serves(public.qorpera_plan_shares, timestamptz) is
	'20261001514000: whether the hourly plan reading is worth a message on a year key: work of a company that fills places could '
	'start, or Claude refused the key and the next answer settles it. Any other login is read without a message, so always.';

create function public.qorpera_claude_week(p_usage jsonb)
returns table (used numeric, resets_at timestamptz) language sql immutable set search_path = '' as $$
	select (item.reading ->> 'usedPercent')::numeric, (item.reading ->> 'resetAt')::timestamptz
	from jsonb_array_elements(p_usage -> 'windows') as item(reading) where item.reading ->> 'id' = 'seven_day' limit 1
$$;

create function public.qorpera_claude_year_key_heard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_read_at timestamptz := (new.usage ->> 'observedAt')::timestamptz;
	v_before record;
	v_now record;
	v_shift numeric;
begin
	if v_read_at > new.refused_at then new.refused_version := null; new.refused_at := null; end if;
	select * into v_before from public.qorpera_claude_week(old.usage);
	-- WHY: a week that is over says nothing of the next one, which can begin at another time.
	if (old.usage ->> 'observedAt')::timestamptz < old.created_at and v_read_at >= old.created_at and v_before.resets_at > v_read_at then
		select * into v_now from public.qorpera_claude_week(new.usage);
		v_shift := abs(extract(epoch from v_now.resets_at - v_before.resets_at));
		if least(v_shift % 604800, 604800 - v_shift % 604800) > 3600 or (v_shift <= 3600 and v_now.used < v_before.used - 2) then
			new.other_account_at := v_read_at; new.provider_account_email := null; end if;
	end if;
	return new;
end $$;
create trigger qorpera_claude_logins_year_key_heard before update of usage on public.qorpera_claude_logins
	for each row when (new.valid_until is not null and new.usage is distinct from old.usage)
	execute function public.qorpera_claude_year_key_heard();

create function public.qorpera_claude_year_key_room()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if (new.usage ->> 'observedAt')::timestamptz >= new.created_at and coalesce((old.usage ->> 'observedAt')::timestamptz
		< (new.usage ->> 'observedAt')::timestamptz - interval '1 hour', true) then
		perform public.qorpera_reckon_plan_rooms_again(new.id); end if;
	return null;
end $$;
-- WHY: triggers run by name, so this one comes after qorpera_claude_logins_plan_reading has kept the reading.
create trigger qorpera_claude_logins_year_key_room after update of usage on public.qorpera_claude_logins
	for each row when (new.valid_until is not null and new.usage is distinct from old.usage)
	execute function public.qorpera_claude_year_key_room();

do $$
declare v_rule text := (select pg_get_constraintdef(oid) from pg_constraint
	where conrelid = 'public.qorpera_member_notifications'::regclass and conname = 'qorpera_member_notifications_kind');
begin
	if v_rule not like '%ARRAY[%' then raise exception '20261001514000: the notice kinds are kept another way'; end if;
	alter table public.qorpera_member_notifications drop constraint qorpera_member_notifications_kind;
	execute 'alter table public.qorpera_member_notifications add constraint qorpera_member_notifications_kind '
		|| replace(v_rule, 'ARRAY[', 'ARRAY[''claude_login_ends''::text, ');
end $$;

create function public.qorpera_claude_year_key_over()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp()
	where user_id = new.owner_user_id and kind = 'claude_login_ends' and dedupe_key = 'claude-login-ends:' || new.id::text
		and acknowledged_at is null;
	return null;
end $$;
create trigger qorpera_claude_logins_year_key_over after update of status on public.qorpera_claude_logins
	for each row when (old.valid_until is not null and old.status = 'active' and new.status <> 'active')
	execute function public.qorpera_claude_year_key_over();

create function public.qorpera_tell_claude_year_keys()
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_login public.qorpera_claude_logins%rowtype;
	v_now timestamptz := statement_timestamp();
	v_days smallint;
begin
	for v_login in select login.* from public.qorpera_claude_logins as login
		where login.valid_until is not null and login.status = 'active' and (login.valid_until <= v_now
			or (login.valid_until <= v_now + interval '7 days' and coalesce(login.end_told_days, 30) > 7)
			or (login.valid_until <= v_now + interval '30 days' and login.end_told_days is null))
		order by login.valid_until, login.id limit 8 for no key update skip locked
	loop
		begin
			if v_login.valid_until <= v_now then
				update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = v_now, key_id = null,
					encrypted_envelope = null, envelope_sha256 = null where id = v_login.id;
				continue;
			end if;
			v_days := case when v_login.valid_until <= v_now + interval '7 days' then 7 else 30 end;
			insert into public.qorpera_member_notifications (profile_id, user_id, kind, subject, dedupe_key)
			select member.profile_id, v_login.owner_user_id, 'claude_login_ends', jsonb_build_object('loginId', v_login.id,
				'account', v_login.provider_account_email, 'until', v_login.valid_until), 'claude-login-ends:' || v_login.id::text
			from public.qorpera_profile_members as member
			where member.user_id = v_login.owner_user_id and member.role in ('owner', 'admin', 'contributor')
				and public.qorpera_company_account_vault(member.profile_id) = v_login.principal_id
			on conflict (profile_id, user_id, kind, dedupe_key) where acknowledged_at is null
			do update set subject = excluded.subject, created_at = clock_timestamp();
			update public.qorpera_claude_logins set end_told_days = v_days where id = v_login.id;
		exception when others then
			raise warning 'The end of Claude login % was not told: %', v_login.id, sqlerrm;
		end;
	end loop;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_describe_model_login_sign_in_v2(uuid,text,uuid,text)',
			$a$	) || case when v_session.model_login_scope = 'account' then jsonb_build_object('scope', 'account')
		else '{}'::jsonb end;$a$,
			$b$	) || case when v_session.model_login_scope = 'account' then jsonb_build_object('scope', 'account')
		else '{}'::jsonb end || case when v_session.claude_year_key then '{"yearKey":true}'::jsonb else '{}'::jsonb end;$b$],
		array['public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
			$a$			and lower(btrim(held.provider_account_email)) = lower(nullif(btrim(p_provider_account_email), ''))
		order by$a$,
			$b$			and case when v_session.claude_year_key then held.id = public.qorpera_claude_login_now(v_session.follows_claude_login_id)
				else lower(btrim(held.provider_account_email)) = lower(nullif(btrim(p_provider_account_email), '')) end
		order by$b$],
		array['public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
			$a$		insert into public.qorpera_claude_logins (
			id, owner_user_id, principal_id, sign_in_session_id, client_connection_id, key_id, encrypted_envelope,
			envelope_sha256, provider_account_reference, provider_account_email
		) values ($a$,
			$b$		-- WHY: Claude Code never says whose account a year key is, so it takes the name of the login its member renewed.
		if v_session.claude_year_key then
			p_provider_account_email := (select held.provider_account_email from public.qorpera_claude_logins as held where held.id = v_same);
		end if;
		insert into public.qorpera_claude_logins (
			valid_until, id, owner_user_id, principal_id, sign_in_session_id, client_connection_id, key_id, encrypted_envelope,
			envelope_sha256, provider_account_reference, provider_account_email
		) values (case when v_session.claude_year_key then v_session.created_at + interval '365 days' end,$b$],
		array['public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
			$a$			and case status when 'active' then lower(provider_account_email)$a$,
			$b$			and (valid_until is null or p_provider_account_email is not null or id = v_same)
			and case when v_session.claude_year_key then id = v_same when status = 'active' then lower(provider_account_email)$b$],
		array['public.qorpera_complete_claude_login_sign_in(uuid,text,uuid,text,uuid,text,text,text,text,text)',
			$a$				when 'needs_sign_in' then lower(provider_account_email)$a$,
			$b$				when status = 'needs_sign_in' then lower(provider_account_email)$b$],
		array['public.qorpera_move_claude_login_work(uuid,uuid)',
			$a$(old.kind = 'api_key'
$a$, $b$(old.kind = 'api_key' or next.valid_until is not null
$b$],
		array['public.qorpera_move_claude_login_work(uuid,uuid)',
			$a$resets = v_from.resets,$a$, $b$resets = case when valid_until is null then v_from.resets end,$b$],
		array['public.qorpera_take_claude_login_renewal(uuid,text,uuid,text)',
			$a$login.status = 'active' and login.kind = 'plan'$a$,
			$b$login.status = 'active' and login.kind = 'plan' and login.valid_until is null$b$],
		array['public.qorpera_take_idle_claude_login_renewal(uuid,text)',
			$a$login.status = 'active' and login.kind = 'plan'$a$,
			$b$login.status = 'active' and login.kind = 'plan' and login.valid_until is null$b$],
		array['public.qorpera_begin_plan_reading(uuid,text,text)',
			$a$			and login.live and login.principal_id = v_authority.principal_id
$a$,
			$b$			and login.principal_id = v_authority.principal_id and (login.live or exists (select 1 from public.qorpera_claude_logins as kept
				where kept.id = login.claude_login_id and public.qorpera_claude_year_key_doubted(kept, v_now)))
			and public.qorpera_plan_reading_serves(share, v_now)
$b$],
		array['public.qorpera_record_claude_login_read(uuid,text,uuid,text,jsonb,jsonb,jsonb)',
			$a$	if v_request.plan_reading then
		if p_usage is not null then perform public.qorpera_keep_claude_plan_windows(v_login.id, p_usage, true); end if;
$a$,
			$b$	if v_login.valid_until is not null then
		perform public.qorpera_claude_year_key_answered(v_login.id, p_usage, coalesce(p_reset ->> 'outcome' = 'refused', false), v_request.created_at);
		p_reset := null;
	end if;
	if v_request.plan_reading then
		if p_usage is not null then perform public.qorpera_keep_claude_plan_windows(v_login.id, p_usage, true); end if;
		if p_usage is not null and v_login.valid_until is not null then perform public.qorpera_reckon_plan_rooms_again(v_login.id); end if;
$b$],
		array['public.qorpera_claude_login_read_request(uuid,text,uuid,text,boolean)',
			$a$v_login.status <> 'active' or v_login.kind <> 'plan'$a$,
			$b$(v_login.status <> 'active' and v_login.key_id is null) or v_login.kind <> 'plan'$b$],
		array['public.qorpera_claude_login_readable(uuid,uuid)',
			$a$claude.status = 'active' and claude.kind = 'plan'$a$, $b$(claude.status = 'active' or claude.key_id is not null) and claude.kind = 'plan'$b$],
		array['public.qorpera_begin_claude_login_read(uuid,uuid,uuid,text,boolean,text)',
			$a$claude.status = 'active' and claude.kind = 'plan'$a$, $b$(claude.status = 'active' or claude.key_id is not null) and claude.kind = 'plan'$b$],
		-- WHY: a year key reads its plan only by a small message. A look at Settings sends one only to ask a refused key again.
		array['public.qorpera_begin_claude_login_read(uuid,uuid,uuid,text,boolean,text)',
			$a$v_usage := p_reset_kind is null and ($a$, $b$v_usage := p_reset_kind is null and (v_login.valid_until is null or (public.qorpera_claude_year_key_doubted(v_login, statement_timestamp())
		and not exists (select 1 from public.qorpera_native_account_refresh_requests as asked where asked.claude_login_id = v_login.id
			and asked.claude_usage and asked.created_at > statement_timestamp() - interval '10 minutes'))) and ($b$],
		array['public.qorpera_begin_claude_login_read(uuid,uuid,uuid,text,boolean,text)',
			$a$v_resets := p_reset_kind is null and ($a$, $b$v_resets := p_reset_kind is null and v_login.valid_until is null and ($b$],
		array['public.qorpera_claude_login_listed(public.qorpera_claude_logins)',
			$a$		'status', p_login.status,$a$,
			$b$		'status', case when public.qorpera_claude_year_key_doubted(p_login, statement_timestamp()) then 'needs_sign_in' else p_login.status end,$b$],
		array['public.qorpera_claude_login_listed(public.qorpera_claude_logins)',
			$a$'lastReset', p_login.last_reset, 'kind', p_login.kind)$a$,
			$b$'lastReset', p_login.last_reset, 'kind', p_login.kind)
		|| case when p_login.valid_until is null then '{}'::jsonb else jsonb_build_object('validUntil', p_login.valid_until,
			'otherAccount', coalesce(p_login.other_account_at > statement_timestamp() - interval '7 days', false)) end$b$],
		array['public.qorpera_list_claude_logins(uuid)',
			$a$		'logins', public.qorpera_claude_logins_listed(v_user)
	);$a$,
			$b$		'logins', public.qorpera_claude_logins_listed(v_user)
	) || case when public.qorpera_claude_year_keys_enabled() then '{"yearKeys":true}'::jsonb else '{}'::jsonb end;$b$],
		array['public.qorpera_record_provider_usage_signal(jsonb,text,timestamptz)',
			$a$		perform public.qorpera_note_model_login_pass_refused(v_lease.credential_capsule_id, v_lease.created_at);$a$,
			$b$		perform public.qorpera_note_model_login_pass_refused(v_lease.credential_capsule_id, v_lease.created_at);
		perform public.qorpera_note_claude_year_key_refused((select link.login_id from public.qorpera_claude_login_links as link
			where link.credential_capsule_id = v_lease.credential_capsule_id), v_lease.created_at);$b$],
		-- WHY: a run at work when its login was replaced keeps the old login, and its readings say nothing of the key.
		array['public.qorpera_record_claude_run_usage(jsonb,jsonb)',
			$a$		and claude.owner_user_id = v_owner
$a$,
			$b$		and claude.owner_user_id = v_owner
		and (claude.valid_until is null or exists (select 1 from public.qorpera_native_provider_connection_leases as lease
			where lease.id = public.qorpera_run_binding_id(p_binding, 'leaseId') and lease.created_at >= claude.created_at))
$b$],
		array['public.qorpera_claude_worker_fall_back(jsonb,text,jsonb)',
			$a$	perform public.qorpera_assert_wake_work_allowed(v_run.id);$a$,
			$b$	if p_reason = 'signed_out' then
		perform public.qorpera_note_claude_year_key_refused(v_worker.claude_login_id, v_run.created_at); end if;
	perform public.qorpera_assert_wake_work_allowed(v_run.id);$b$],
		array['public.qorpera_end_unrenewed_claude_logins()',
			$a$set status = 'revoked', revoked_at = statement_timestamp()
$a$, $b$set status = 'revoked', revoked_at = statement_timestamp(), key_id = null,
				encrypted_envelope = null, envelope_sha256 = null
$b$],
		array['public.qorpera_end_unrenewed_claude_logins()',
			$a$begin
	for v_due in$a$, $b$begin
	begin
		perform public.qorpera_tell_claude_year_keys();
	exception when others then
		raise warning 'The ends of Claude logins were not looked at: %', sqlerrm;
	end;
	for v_due in$b$]];
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001514000 anchor % found % time(s) in %', v_i, v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_claude_year_keys_enabled()', 'public.qorpera_ask_claude_year_key(uuid,uuid,uuid)',
		'public.qorpera_note_claude_year_key_refused(uuid,timestamptz)', 'public.qorpera_claude_week(jsonb)',
		'public.qorpera_plan_reading_serves(public.qorpera_plan_shares,timestamptz)',
		'public.qorpera_claude_year_key_doubted(public.qorpera_claude_logins,timestamptz)',
		'public.qorpera_claude_year_key_answered(uuid,jsonb,boolean,timestamptz)', 'public.qorpera_reckon_plan_rooms_again(uuid)',
		'public.qorpera_claude_year_key_room()',
		'public.qorpera_claude_year_key_heard()', 'public.qorpera_claude_year_key_over()',
		'public.qorpera_tell_claude_year_keys()']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_function);
	end loop;
end $$;
grant execute on function public.qorpera_ask_claude_year_key(uuid, uuid, uuid) to authenticated;
