set local lock_timeout = '3s';

alter table public.qorpera_claude_keys
	add column trouble text check (trouble in ('credit', 'own_limit')),
	add column notice_reason text,
	add column notice_since timestamptz,
	add column notice_until timestamptz,
	add column check_token uuid,
	add column check_until timestamptz,
	add column check_rest_until timestamptz;
create index qorpera_claude_keys_told on public.qorpera_claude_keys(login_id)
	where notice_reason is not null or month_spend_microusd >= monthly_cap_cents * 10000;

create table public.qorpera_claude_key_opens (
	run_id uuid not null references public.qorpera_execution_runs(id) on delete cascade,
	lease_id uuid not null,
	login_id uuid not null references public.qorpera_claude_logins(id) on delete cascade,
	opened_at timestamptz not null default clock_timestamp(),
	primary key (run_id, lease_id, login_id)
);
create index qorpera_claude_key_opens_login on public.qorpera_claude_key_opens(login_id);
create table public.qorpera_claude_key_spend (
	run_id uuid not null references public.qorpera_execution_runs(id) on delete cascade,
	lease_id uuid not null,
	process_id uuid not null,
	part text not null check (part in ('turn', 'review', 'work')),
	login_id uuid not null references public.qorpera_claude_logins(id) on delete cascade,
	models jsonb not null default '{}' check (jsonb_typeof(models) = 'object'),
	cost_microusd bigint not null default 0 check (cost_microusd >= 0),
	booked_microusd bigint not null default 0 check (booked_microusd >= 0),
	reported_at timestamptz not null default clock_timestamp(),
	primary key (run_id, lease_id, process_id, part)
);
create index qorpera_claude_key_spend_login on public.qorpera_claude_key_spend(login_id);
alter table public.qorpera_claude_key_opens enable row level security;
alter table public.qorpera_claude_key_spend enable row level security;
revoke all on public.qorpera_claude_key_opens, public.qorpera_claude_key_spend
	from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_runtime_workers
	add column claude_held_sequence bigint,
	add column claude_held_count integer not null default 0;

create function pg_temp.ckm_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then
		raise exception '20260930997000 anchor found % time(s) in %: %', v_found, p_target, left(p_old, 120); end if;
	execute replace(v_definition, p_old, p_new);
end $$;

create function public.qorpera_claude_key_prices()
returns table(model text, long_prompt boolean, input numeric, write_5m numeric, write_1h numeric, cache_read numeric, output numeric)
language sql immutable set search_path = '' as $$
	values ('claude-opus-5-6', false, 4.0, 5.0, 8.0, 0.20, 20.0),
		('claude-opus-5-5', false, 4.0, 5.0, 8.0, 0.20, 20.0),
		('claude-fable-5-2', false, 8.0, 10.0, 16.0, 0.20, 40.0),
		('claude-sonnet-5-6', false, 2.0, 2.50, 4.0, 0.10, 10.0),
		('claude-sonnet-5-5', false, 2.0, 2.50, 4.0, 0.10, 10.0),
		('claude-haiku-5-5', false, 0.10, 0.125, 0.20, 0.01, 0.50),
		('claude-haiku-5-5', true, 0.50, 0.625, 1.0, 0.05, 2.50)
$$;
create function public.qorpera_claude_key_cost(p_models jsonb)
returns bigint language sql immutable set search_path = '' as $$
	with highest as (
		select max(input) as input, max(write_5m) as write_5m, max(write_1h) as write_1h, max(cache_read) as cache_read,
			max(output) as output from public.qorpera_claude_key_prices()
	), used as (
		select regexp_replace(regexp_replace(lower(item.key), '\[[^\]]*\]$', ''), '-\d{8}$', '') as model, item.value as n
		from jsonb_each(p_models) as item
	)
	select coalesce(ceil(sum(
		(n ->> 'input')::numeric * coalesce(price.input, highest.input)
		+ (n ->> 'write5m')::numeric * coalesce(price.write_5m, highest.write_5m)
		+ (n ->> 'write1h')::numeric * coalesce(price.write_1h, highest.write_1h)
		+ (n ->> 'cacheRead')::numeric * coalesce(price.cache_read, highest.cache_read)
		+ (n ->> 'output')::numeric * coalesce(price.output, highest.output)
		+ (n ->> 'longInput')::numeric * coalesce(longer.input, price.input, highest.input)
		+ (n ->> 'longWrite5m')::numeric * coalesce(longer.write_5m, price.write_5m, highest.write_5m)
		+ (n ->> 'longWrite1h')::numeric * coalesce(longer.write_1h, price.write_1h, highest.write_1h)
		+ (n ->> 'longCacheRead')::numeric * coalesce(longer.cache_read, price.cache_read, highest.cache_read)
		+ (n ->> 'longOutput')::numeric * coalesce(longer.output, price.output, highest.output)
		+ (n ->> 'searches')::numeric * 10000)), 0)::bigint
	from used cross join highest
	left join public.qorpera_claude_key_prices() as price on price.model = used.model and not price.long_prompt
	left join public.qorpera_claude_key_prices() as longer on longer.model = used.model and longer.long_prompt
$$;
create function public.qorpera_claude_key_totals(p_before jsonb, p_models jsonb)
returns jsonb language sql immutable set search_path = '' as $$
	select coalesce(jsonb_object_agg(counted.model, counted.totals), '{}'::jsonb) from (
		select highest.model, jsonb_object_agg(highest.field, highest.total) as totals from (
			select seen.model, field.key as field, max((field.value #>> '{}')::bigint) as total from (
				select item.key as model, item.value as counts from jsonb_each(p_before) as item
				union all
				select row_of.value ->> 'model', row_of.value - 'model' from jsonb_array_elements(p_models) as row_of(value)
			) as seen cross join lateral jsonb_each(seen.counts) as field
			group by seen.model, field.key) as highest
		group by highest.model) as counted
$$;
create function public.qorpera_claude_key_report_valid(p_report jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare v_row jsonb;
	c_fields constant text[] := array['cacheRead', 'input', 'longCacheRead', 'longInput', 'longOutput', 'longWrite1h', 'longWrite5m',
		'model', 'output', 'searches', 'write1h', 'write5m'];
begin
	if jsonb_typeof(p_report) is distinct from 'object' or (select array_agg(key order by key collate "C") from jsonb_object_keys(p_report) as key)
			is distinct from array['claudeLoginId', 'costMicrousd', 'models', 'part', 'problem', 'processId', 'schema', 'worked']
		or p_report ->> 'schema' is distinct from 'qorpera.claude-key-use-report/v1'
		or coalesce(p_report ->> 'part', '') not in ('turn', 'review', 'work')
		or jsonb_typeof(p_report -> 'worked') <> 'boolean' or jsonb_typeof(p_report -> 'models') <> 'array'
		or jsonb_array_length(p_report -> 'models') > 32
		or not (p_report -> 'costMicrousd' = 'null'::jsonb
			or (jsonb_typeof(p_report -> 'costMicrousd') = 'number' and p_report ->> 'costMicrousd' ~ '^\d{1,12}$')) then
		return false; end if;
	for v_row in select value from jsonb_array_elements(p_report -> 'models') loop
		if jsonb_typeof(v_row) <> 'object' or (select array_agg(key order by key collate "C") from jsonb_object_keys(v_row) as key) is distinct from c_fields
			or jsonb_typeof(v_row -> 'model') <> 'string' or v_row ->> 'model' !~ '^[A-Za-z0-9._:@/\[\]-]{1,120}$'
			or exists (select 1 from jsonb_each(v_row - 'model') as field
				where jsonb_typeof(field.value) <> 'number' or field.value #>> '{}' !~ '^\d{1,10}$') then
			return false; end if;
	end loop;
	if (select count(distinct value ->> 'model') from jsonb_array_elements(p_report -> 'models'))
		<> jsonb_array_length(p_report -> 'models') then return false; end if;
	if p_report -> 'problem' = 'null'::jsonb then return true; end if;
	return jsonb_typeof(p_report -> 'problem') = 'object'
		and (select array_agg(key order by key) from jsonb_object_keys(p_report -> 'problem') as key) is not distinct from array['kind', 'until']
		and coalesce(p_report #>> '{problem,kind}', '') in ('refused', 'credit', 'own_limit', 'anthropic_cap', 'busy')
		and (p_report #> '{problem,until}' = 'null'::jsonb or (jsonb_typeof(p_report #> '{problem,until}') = 'string'
			and p_report #>> '{problem,until}' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$'));
end $$;

create function public.qorpera_claude_key_month_end()
returns timestamptz language sql stable set search_path = '' as $$
	select (date_trunc('month', timezone('UTC', clock_timestamp())) + interval '1 month') at time zone 'UTC'
$$;
create function public.qorpera_claude_key_capped(p_key public.qorpera_claude_keys)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_claude_key_month_spend(p_key) >= p_key.monthly_cap_cents * 10000::bigint, false)
$$;
create function public.qorpera_claude_key_held_until(p_login_id uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest(case when public.qorpera_claude_key_capped(key) then public.qorpera_claude_key_month_end() end,
		case when key.hold_until > clock_timestamp() then key.hold_until end)
	from public.qorpera_claude_keys as key where key.login_id = p_login_id
$$;
create function public.qorpera_claude_key_waits(p_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_keys as key join public.qorpera_claude_logins as login on login.id = key.login_id
		where key.login_id = p_login_id and (login.status = 'needs_sign_in' or (login.status = 'active'
			and (public.qorpera_claude_key_held_until(key.login_id) is not null or (login.refused_version = login.version
				and login.refused_at > clock_timestamp() - interval '30 minutes')))))
$$;
create or replace function public.qorpera_claude_key_hold(p_login_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('reason', case when public.qorpera_claude_key_capped(key)
				and (key.hold_until is null or key.hold_until < held.until) then 'cap' else key.hold_reason end,
		'until', to_char(held.until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
	from public.qorpera_claude_keys as key
	cross join lateral (select public.qorpera_claude_key_held_until(key.login_id) as until) as held
	where key.login_id = p_login_id and held.until is not null
$$;
create or replace function public.qorpera_claude_key_trouble(p_login_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select key.trouble from public.qorpera_claude_keys as key where key.login_id = p_login_id
$$;
create or replace function public.qorpera_claude_key_remaining(p_login_id uuid)
returns bigint language sql stable security definer set search_path = '' as $$
	select case when public.qorpera_claude_key_held_until(key.login_id) is not null then 0
		when key.monthly_cap_cents is not null then greatest(0, key.monthly_cap_cents * 10000::bigint - public.qorpera_claude_key_month_spend(key)) end
	from public.qorpera_claude_keys as key where key.login_id = p_login_id
$$;

alter table public.qorpera_member_notifications drop constraint qorpera_member_notifications_kind;
alter table public.qorpera_member_notifications add constraint qorpera_member_notifications_kind check (kind in (
	'claude_key_held', 'gemini_cap_reached', 'good_will_card_failed', 'interface_supervision_ended', 'provider_usage_limit',
	'routine_needs_model_account', 'routine_payer_changed', 'routine_suspended', 'run_no_progress', 'sponsor_handoff'));

create function public.qorpera_claude_key_told_by_work(p_login_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_member_notifications as told
		left join public.qorpera_cloud_routines as routine on routine.id = (told.subject ->> 'routineId')::uuid
		left join public.qorpera_cloud_routine_versions as version on version.routine_id = routine.id
			and version.version = routine.current_version
		left join public.qorpera_surface_automations as automation on automation.id = (told.subject ->> 'automationId')::uuid
		where told.user_id = p_user_id and told.kind = 'routine_needs_model_account' and told.acknowledged_at is null
			and told.subject ? 'claude' and told.subject ->> 'claude' = 'sign_in' and p_login_id
				= public.qorpera_binding_claude_login(coalesce(version.sponsor_binding_id, automation.claude_binding_id)))
$$;
create function public.qorpera_tell_claude_key_owner(p_login_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_key public.qorpera_claude_keys%rowtype; v_login public.qorpera_claude_logins%rowtype; v_hold jsonb; v_reason text; v_until text;
	v_dedupe text := 'claude-key:' || p_login_id::text;
begin
	select * into v_key from public.qorpera_claude_keys where login_id = p_login_id for update;
	select * into v_login from public.qorpera_claude_logins where id = p_login_id;
	if v_key.login_id is null then return; end if;
	if v_login.status = 'needs_sign_in' then
		v_reason := case when public.qorpera_claude_key_told_by_work(p_login_id, v_login.owner_user_id) then 'work' else 'refused' end;
	elsif v_login.status = 'active' then
		v_hold := public.qorpera_claude_key_hold(p_login_id);
		v_reason := case when v_hold ->> 'reason' = 'busy' then coalesce(v_key.trouble, 'busy')
			else coalesce(v_hold ->> 'reason', v_key.trouble) end;
		v_until := v_hold ->> 'until';
	end if;
	if (v_reason, v_until::timestamptz) is distinct from (v_key.notice_reason, v_key.notice_until) then
		update public.qorpera_claude_keys set notice_reason = v_reason, notice_until = v_until::timestamptz, notice_since = case
			when v_reason is not distinct from notice_reason then notice_since when v_reason is not null then clock_timestamp() end
		where login_id = p_login_id returning * into v_key;
	end if;
	if v_reason is null or v_reason = 'work' then
		update public.qorpera_member_notifications set acknowledged_at = clock_timestamp()
		where user_id = v_login.owner_user_id and kind = 'claude_key_held' and dedupe_key = v_dedupe and acknowledged_at is null;
		return;
	end if;
	insert into public.qorpera_member_notifications as notice (profile_id, user_id, kind, subject, dedupe_key)
	select distinct link.profile_id, v_login.owner_user_id, 'claude_key_held',
		jsonb_build_object('loginId', p_login_id, 'keyHint', v_key.key_hint, 'reason', v_reason, 'until', v_until), v_dedupe
	from public.qorpera_claude_login_links as link
	join public.qorpera_profile_members as member on member.profile_id = link.profile_id
		and member.user_id = v_login.owner_user_id and member.role in ('owner', 'admin', 'contributor')
	where link.login_id = p_login_id and link.owner_user_id = v_login.owner_user_id
		and not exists (select 1 from public.qorpera_member_notifications as told where told.profile_id = link.profile_id
			and told.user_id = v_login.owner_user_id and told.kind = 'claude_key_held' and told.dedupe_key = v_dedupe
			and told.acknowledged_at is not null and told.subject ->> 'reason' = v_reason
			and told.acknowledged_at >= v_key.notice_since)
	on conflict (profile_id, user_id, kind, dedupe_key) where acknowledged_at is null
	do update set subject = excluded.subject, created_at = case when notice.subject ->> 'reason' = excluded.subject ->> 'reason'
		then notice.created_at else clock_timestamp() end
	where notice.subject is distinct from excluded.subject;
end $$;
create function public.qorpera_claude_key_untold(p_key public.qorpera_claude_keys)
returns boolean language sql stable security definer set search_path = '' as $$
	select case login.status
		when 'needs_sign_in' then p_key.notice_reason is distinct from
			case when public.qorpera_claude_key_told_by_work(login.id, login.owner_user_id) then 'work' else 'refused' end
		when 'active' then coalesce(p_key.notice_until <= clock_timestamp(), false)
			or (p_key.notice_reason is null and public.qorpera_claude_key_capped(p_key))
		else p_key.notice_reason is not null end
		or (login.status <> 'revoked' and p_key.notice_reason <> 'work' and exists (
			select 1 from public.qorpera_claude_login_links as link
			join public.qorpera_profile_members as member on member.profile_id = link.profile_id
				and member.user_id = login.owner_user_id and member.role in ('owner', 'admin', 'contributor')
			where link.login_id = login.id and link.owner_user_id = login.owner_user_id
				and not exists (select 1 from public.qorpera_member_notifications as told where told.profile_id = link.profile_id
					and told.user_id = login.owner_user_id and told.kind = 'claude_key_held'
					and told.dedupe_key = 'claude-key:' || login.id::text and (told.acknowledged_at is null
						or (told.subject ->> 'reason' = p_key.notice_reason and told.acknowledged_at >= p_key.notice_since)))))
	from public.qorpera_claude_logins as login where login.id = p_key.login_id
$$;
create function public.qorpera_claude_key_pass(p_limit integer default 200)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_login uuid; v_count integer := 0;
begin
	for v_login in select key.login_id from public.qorpera_claude_keys as key
		where (key.notice_reason is not null or key.month_spend_microusd >= key.monthly_cap_cents * 10000)
			and public.qorpera_claude_key_untold(key)
		order by key.login_id limit p_limit for update skip locked loop
		perform public.qorpera_tell_claude_key_owner(v_login);
		v_count := v_count + 1;
	end loop;
	return v_count;
end $$;
select pg_temp.ckm_replace('public.qorpera_reconcile_runner_orchestrator(uuid)'::regprocedure, $old$	return v_result;
$old$, $new$	begin
		perform public.qorpera_claude_key_pass();
	exception when others then
		raise warning 'qorpera_claude_key_pass: % (%)', sqlerrm, sqlstate;
	end;
	return v_result;
$new$);

create function public.qorpera_note_claude_key_opened(p_binding jsonb, p_opened jsonb)
returns void language sql security definer set search_path = '' as $$
	insert into public.qorpera_claude_key_opens(run_id, lease_id, login_id)
	select public.qorpera_run_binding_id(p_binding, 'runId'), public.qorpera_run_binding_id(p_binding, 'leaseId'), key.login_id
	from public.qorpera_claude_keys as key
	where p_opened ->> 'state' = 'open' and key.login_id = (p_opened ->> 'claudeLoginId')::uuid
	on conflict do nothing
$$;
select pg_temp.ckm_replace('public.qorpera_open_claude_login_for_run(uuid,text,jsonb,bigint)'::regprocedure, $old$	return v;
end$old$, $new$	perform public.qorpera_note_claude_key_opened(p_binding, v);
	return v;
end$new$);
create or replace function public.qorpera_open_claude_login_for_run(p_broker_authority_id uuid, p_broker_capability_sha256 text,
	p_binding jsonb)
returns jsonb language sql security definer set search_path = '' as $$
	select public.qorpera_open_claude_login_for_run(p_broker_authority_id, p_broker_capability_sha256, p_binding, null)
$$;

create function public.qorpera_report_claude_key_use(p_binding jsonb, p_report jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_run uuid := public.qorpera_run_binding_id(p_binding, 'runId'); v_lease uuid := public.qorpera_run_binding_id(p_binding, 'leaseId');
	v_opened uuid; v_process uuid; v_login uuid; v_row public.qorpera_claude_logins%rowtype; v_key public.qorpera_claude_keys%rowtype;
	v_spend public.qorpera_claude_key_spend%rowtype; v_booked bigint; v_kind text; v_until timestamptz; v_now timestamptz;
	v_month text; v_hold jsonb; v_reason text; v_rank constant jsonb := '{"busy":0,"own_limit":1,"credit":1,"anthropic_cap":2}';
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Claude key use is the runtime''s' using errcode = '42501'; end if;
	if not public.qorpera_claude_key_report_valid(p_report) then
		raise exception 'Claude key use is invalid' using errcode = '22023'; end if;
	v_opened := public.qorpera_run_binding_id(p_report, 'claudeLoginId');
	v_process := public.qorpera_run_binding_id(p_report, 'processId');
	if v_run is null or v_lease is null or v_opened is null or v_process is null
		or not exists (select 1 from public.qorpera_claude_key_opens as opened
			where opened.run_id = v_run and opened.lease_id = v_lease and opened.login_id = v_opened)
		or not exists (
			select 1 from public.qorpera_native_provider_connection_leases as lease
			where lease.id = v_lease and lease.run_id = v_run and lease.job_id = public.qorpera_run_binding_id(p_binding, 'jobId')
				and lease.runner_id = public.qorpera_run_binding_id(p_binding, 'runnerId')
				and lease.assignment_id = public.qorpera_run_binding_id(p_binding, 'assignmentId')
				and coalesce(lease.released_at, clock_timestamp()) > clock_timestamp() - interval '1 day'
			union all
			select 1 from public.qorpera_native_provider_connection_lease_history as lease
			where lease.lease_id = v_lease and lease.run_id = v_run and lease.job_id = public.qorpera_run_binding_id(p_binding, 'jobId')
				and lease.runner_id = public.qorpera_run_binding_id(p_binding, 'runnerId')
				and lease.assignment_id = public.qorpera_run_binding_id(p_binding, 'assignmentId')
				and lease.released_at > clock_timestamp() - interval '1 day') then
		raise exception 'This run did not open that Claude key' using errcode = '42501'; end if;
	v_kind := p_report #>> '{problem,kind}';
	if v_kind = 'refused' then
		perform 1 from public.qorpera_claude_logins where id = v_opened for update;
	else
		perform 1 from public.qorpera_claude_logins where id = v_opened for key share;
	end if;

	v_login := v_opened;
	for v_step in 1..32 loop
		v_login := public.qorpera_claude_login_now(v_login);
		select * into v_key from public.qorpera_claude_keys where login_id = v_login for update;
		if not found then raise exception 'This Claude key is gone' using errcode = '42501'; end if;
		exit when public.qorpera_claude_login_now(v_login) = v_login;
	end loop;
	if public.qorpera_claude_login_now(v_login) is distinct from v_login then
		raise exception 'This Claude key is being replaced' using errcode = '55P03'; end if;
	v_now := clock_timestamp();
	v_month := to_char(timezone('UTC', v_now), 'YYYY-MM');

	insert into public.qorpera_claude_key_spend(run_id, lease_id, process_id, part, login_id)
	values (v_run, v_lease, v_process, p_report ->> 'part', v_opened) on conflict do nothing;
	select * into v_spend from public.qorpera_claude_key_spend
	where run_id = v_run and lease_id = v_lease and process_id = v_process and part = p_report ->> 'part' for update;
	if v_spend.login_id <> v_opened then
		raise exception 'A Claude Code process works on one login' using errcode = '42501'; end if;
	v_booked := v_spend.booked_microusd;
	v_spend.models := public.qorpera_claude_key_totals(v_spend.models, p_report -> 'models');
	if (select count(*) from jsonb_object_keys(v_spend.models)) > 64 then
		raise exception 'Claude key use names too many models' using errcode = '22023'; end if;
	v_spend.cost_microusd := greatest(v_spend.cost_microusd, coalesce((p_report ->> 'costMicrousd')::bigint, 0));
	v_spend.booked_microusd := greatest(v_booked, v_spend.cost_microusd, public.qorpera_claude_key_cost(v_spend.models));
	update public.qorpera_claude_key_spend set models = v_spend.models, cost_microusd = v_spend.cost_microusd,
		booked_microusd = v_spend.booked_microusd, reported_at = v_now
	where run_id = v_run and lease_id = v_lease and process_id = v_process and part = v_spend.part;
	update public.qorpera_claude_keys set spend_month = v_month,
		month_spend_microusd = public.qorpera_claude_key_month_spend(v_key) + v_spend.booked_microusd - v_booked
	where login_id = v_login returning * into v_key;

	select * into v_row from public.qorpera_claude_logins where id = v_login;
	if v_login = v_opened and v_row.status = 'active' then
		if (p_report ->> 'worked')::boolean and (v_key.hold_until is null or v_key.hold_until <= v_now) then
			update public.qorpera_claude_keys set trouble = null, hold_until = null, hold_reason = null
			where login_id = v_login returning * into v_key;
		end if;
		if v_kind = 'refused' then
			update public.qorpera_claude_logins set refused_version = version, refused_at = v_now
			where id = v_login and (refused_version is distinct from version or refused_at < v_now - interval '1 minute');
		elsif v_kind is not null then
			v_until := case v_kind when 'anthropic_cap' then public.qorpera_claude_key_month_end()
				when 'busy' then v_now + interval '1 hour' when 'credit' then v_now + interval '6 hours'
				else coalesce((select named.at from (select (p_report #>> '{problem,until}')::timestamptz as at) as named
					where named.at > v_now and named.at < v_now + interval '62 days'), v_now + interval '6 hours') end;
			update public.qorpera_claude_keys set trouble = case when v_kind in ('credit', 'own_limit') then v_kind else trouble end,
				hold_until = case when holds.new then v_until else hold_until end,
				hold_reason = case when holds.new then v_kind else hold_reason end
			from (select v_key.hold_until is null or v_key.hold_until <= v_now or (v_until > v_key.hold_until
				and (v_rank ->> v_kind)::integer >= (v_rank ->> v_key.hold_reason)::integer) as new) as holds
			where login_id = v_login returning qorpera_claude_keys.* into v_key;
		end if;
	end if;
	perform public.qorpera_tell_claude_key_owner(v_login);

	v_hold := public.qorpera_claude_key_hold(v_login);
	v_reason := case when v_row.status = 'revoked' then 'removed'
		when v_row.status = 'needs_sign_in' or v_kind = 'refused' and v_login = v_opened then 'refused'
		when v_login = v_opened then v_hold ->> 'reason'
		when public.qorpera_claude_key_capped(v_key) then 'cap' end;
	return jsonb_build_object('schema', 'qorpera.claude-key-use/v1', 'stop', v_reason is not null, 'reason', v_reason,
		'holdUntil', case when v_reason in ('removed', 'refused') then null when v_reason is not null then v_hold ->> 'until' end,
		'remainingMicrousd', case when v_reason is not null then 0 when v_login = v_opened then public.qorpera_claude_key_remaining(v_login)
			when v_key.monthly_cap_cents is not null then greatest(0, v_key.monthly_cap_cents * 10000::bigint - v_key.month_spend_microusd) end);
end $$;

select pg_temp.ckm_replace('public.qorpera_native_account_usage_limit_reset_company(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$declare v_reset timestamptz;
begin
$old$, $new$declare v_reset timestamptz; v_key uuid;
begin
	select key.login_id into v_key from public.qorpera_claude_login_links as link
	join public.qorpera_claude_keys as key on key.login_id = link.login_id where link.connection_id = p_connection_id;
	if found then return public.qorpera_claude_key_held_until(v_key); end if;
$new$)) as sides(old, new);
select pg_temp.ckm_replace('public.qorpera_record_provider_usage_signal(jsonb,text,timestamptz)'::regprocedure,
	$old$	if p_signal_kind = 'usage_limit' then
		-- A member$old$, $new$	if p_signal_kind = 'usage_limit' and not exists (select 1 from public.qorpera_claude_login_links as link
		join public.qorpera_claude_keys as key on key.login_id = link.login_id where link.connection_id = v_connection.id) then
		-- A member$new$);
select pg_temp.ckm_replace('public.qorpera_claude_worker_waits(public.qorpera_runtime_workers)'::regprocedure,
	$old$		and public.qorpera_claude_worker_active_count(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id),
			p_worker.id)
			>= public.qorpera_claude_background_cap(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id))$old$,
	$new$		and (public.qorpera_claude_worker_active_count(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id),
			p_worker.id)
			>= public.qorpera_claude_background_cap(coalesce(p_worker.requested_by_user_id, p_worker.owner_user_id))
			or public.qorpera_claude_key_waits(public.qorpera_claude_worker_login_now(p_worker)))$new$);
select pg_temp.ckm_replace('public.qorpera_surface_claude_turns_wait(timestamptz,integer)'::regprocedure,
	$old$			and worker.owner_sponsor_binding_id = session.claude_binding_id
		where session.claude_binding_id is not null and session.state in ('running', 'reconciling_running')
			and case public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
				when 'ok' then public.qorpera_claude_worker_waits(worker)
				else public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
					in ('used_up', 'sign_in') end
$old$, $new$			and (session.claude_binding_id is null or worker.owner_sponsor_binding_id = session.claude_binding_id)
		where session.state in ('running', 'reconciling_running')
			and case when session.claude_binding_id is null then worker.harness = 'claude-code' and worker.claude_login_id is not null
				and public.qorpera_claude_key_waits(public.qorpera_claude_worker_login_now(worker))
			else case public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
				when 'ok' then public.qorpera_claude_worker_waits(worker)
				else public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
					in ('used_up', 'sign_in') end end
$new$);
select pg_temp.ckm_replace('public.qorpera_claude_worker_lease_take(public.qorpera_runtime_workers,uuid)'::regprocedure,
	$old$	if public.qorpera_claude_worker_active_count(v_owner, p_worker.id)
$old$, $new$	if public.qorpera_claude_key_waits(public.qorpera_claude_worker_login_now(p_worker)) then return false; end if;
	if public.qorpera_claude_worker_active_count(v_owner, p_worker.id)
$new$);
select pg_temp.ckm_replace('public.qorpera_claude_worker_active_count(uuid,uuid)'::regprocedure,
	$old$				where login.id = lease.claude_login_id and login.status = 'needs_sign_in'))$old$,
	$new$				where login.id = lease.claude_login_id and login.status = 'needs_sign_in')
			and not exists (select 1 from public.qorpera_claude_keys as key
				join public.qorpera_wake_occurrences as wake on wake.id = lease.wake_id
				join public.qorpera_execution_runs as paused on paused.id = wake.run_id
				join public.qorpera_runner_jobs as job on job.id = paused.job_id
				where key.login_id = lease.claude_login_id and job.status = 'queued'
					and public.qorpera_claude_key_held_until(key.login_id) is not null))$new$);
select pg_temp.ckm_replace('public.qorpera_claude_run_holds(uuid,uuid,uuid)'::regprocedure,
	$old$		and not exists (select 1 from public.qorpera_wake_occurrences as wake
$old$, $new$		and not (login.kind = 'api_key' and public.qorpera_claude_key_held_until(login.id) is not null
			and exists (select 1 from public.qorpera_execution_runs as paused join public.qorpera_runner_jobs as job on job.id = paused.job_id
				where paused.id = reservation.run_id and job.status = 'queued'))
		and not exists (select 1 from public.qorpera_wake_occurrences as wake
$new$);

create function public.qorpera_claude_key_held_suffix(p_worker public.qorpera_runtime_workers)
returns text language sql immutable set search_path = '' as $$
	select case when p_worker.claude_held_sequence = p_worker.sequence then ':held:' || p_worker.claude_held_count else '' end
$$;
select pg_temp.ckm_replace('public.qorpera_begin_coding_turn(uuid,uuid,jsonb)'::regprocedure,
	$old$'worker-dispatch:' || v_worker.id::text || ':' || v_worker.sequence::text,$old$,
	$new$'worker-dispatch:' || v_worker.id::text || ':' || v_worker.sequence::text
			|| public.qorpera_claude_key_held_suffix(v_worker),$new$);
select pg_temp.ckm_replace('public.qorpera_folder_workers_company(uuid,integer)'::regprocedure,
	$old$							|| case when v_worker.claude_fallback_sequence = v_worker.sequence then ':codex' else '' end,$old$,
	$new$							|| case when v_worker.claude_fallback_sequence = v_worker.sequence then ':codex'
								else public.qorpera_claude_key_held_suffix(v_worker) end,$new$);
create table public.qorpera_coding_turn_held_occurrences (
	worker_id uuid not null references public.qorpera_runtime_workers(id) on delete cascade,
	sequence integer not null,
	occurrence_id uuid not null unique,
	primary key (worker_id, sequence, occurrence_id)
);
alter table public.qorpera_coding_turn_held_occurrences enable row level security;
revoke all on public.qorpera_coding_turn_held_occurrences from public, anon, authenticated, service_role, qorpera_secret_broker;
create view public.qorpera_coding_turn_occurrences with (security_invoker = true) as
	select turn.worker_id, turn.sequence, turn.occurrence_id from public.qorpera_coding_session_turns as turn
	where turn.occurrence_id is not null
	union
	select held.worker_id, held.sequence, held.occurrence_id from public.qorpera_coding_turn_held_occurrences as held;
revoke all on public.qorpera_coding_turn_occurrences from public, anon, authenticated, service_role, qorpera_secret_broker;
select pg_temp.ckm_replace(target.fn, target.old, target.new)
from (values
	('public.qorpera_coding_session_turn_guard()'::regprocedure,
		$old$		or (old.occurrence_id is not null and new.occurrence_id is distinct from old.occurrence_id)$old$,
		$new$		or (old.occurrence_id is not null and new.occurrence_id is distinct from old.occurrence_id
			and not exists (select 1 from public.qorpera_coding_turn_held_occurrences as held where held.worker_id = old.worker_id
				and held.sequence = old.sequence and held.occurrence_id = old.occurrence_id))$new$),
	('public.qorpera_coding_session_narrow(uuid)'::regprocedure, $old$exists (select 1 from public.qorpera_coding_session_turns turn
			join$old$, $new$exists (select 1 from public.qorpera_coding_turn_occurrences turn
			join$new$),
	('public.qorpera_coding_turn_runs(uuid,timestamptz)'::regprocedure, $old$from public.qorpera_coding_session_turns turn$old$,
		$new$from public.qorpera_coding_turn_occurrences turn$new$),
	('public.qorpera_memory_run_machine_narrow(uuid,uuid)'::regprocedure,
		$old$		join public.qorpera_coding_session_turns turn on turn.occurrence_id = o.id$old$,
		$new$		join public.qorpera_coding_turn_occurrences began on began.occurrence_id = o.id
		join public.qorpera_coding_session_turns turn on turn.worker_id = began.worker_id and turn.sequence = began.sequence$new$),
	('public.qorpera_folder_erasure_step(integer,integer,integer)'::regprocedure,
		$old$join public.qorpera_coding_session_turns turn on turn.occurrence_id = o.id$old$,
		$new$join public.qorpera_coding_turn_occurrences turn on turn.occurrence_id = o.id$new$)) as target(fn, old, new);
create function public.qorpera_claude_key_replaced_in(p_run_id uuid, p_lease_id uuid, p_login_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_logins as login where login.id = p_login_id and login.kind = 'api_key'
			and login.status = 'active')
		and exists (select 1 from public.qorpera_claude_key_opens as opened where opened.run_id = p_run_id
			and opened.lease_id = p_lease_id
			and public.qorpera_claude_login_now(opened.login_id) = p_login_id)
		and not exists (select 1 from public.qorpera_claude_key_opens as opened where opened.run_id = p_run_id
			and opened.lease_id = p_lease_id and opened.login_id = p_login_id)
$$;
create function public.qorpera_claude_key_pause_until(p_run_id uuid, p_login_id uuid, p_replaced boolean, p_timed boolean)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest(coalesce(public.qorpera_claude_key_held_until(p_login_id), statement_timestamp()), statement_timestamp()
		+ case when p_replaced or public.qorpera_claude_key_held_until(p_login_id) is not null then interval '1 minute'
			when not p_timed then interval '6 hours'
			else (array[1, 10, 60, 360])[least(4, 1 + (select count(*)::integer from public.qorpera_execution_run_events as paused
				where paused.run_id = p_run_id and paused.event_type = 'run_paused' and paused.payload ->> 'pausedFor' is null
					and paused.created_at > statement_timestamp() - interval '1 day'))] * interval '1 minute' end)
$$;
select pg_temp.ckm_replace('public.qorpera_resume_run_from_log(uuid,text,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_paused_for text;
begin
$old$, $new$	v_paused_for text;
	v_key uuid;
	v_replaced boolean := false;
begin
$new$),
	($old$	v_rate_limit_until := public.qorpera_rate_limit_wait_until(v_job.id);
$old$, $new$	v_rate_limit_until := public.qorpera_rate_limit_wait_until(v_job.id);
	select login.id into v_key from public.qorpera_run_claude_login(v_run) as login where login.kind = 'api_key';
	if v_key is not null then
		-- WHY: a limit raised or a hold ended at this moment is seen here, or its release sees this job waiting.
		perform 1 from public.qorpera_claude_keys as held where held.login_id = v_key for share;
		v_replaced := exists (select 1 from public.qorpera_native_provider_connection_leases as lease where lease.run_id = v_run.id
			and lease.assignment_id = v_job.client_lease_id and public.qorpera_claude_key_replaced_in(v_run.id, lease.id, v_key));
		if v_replaced and v_rate_limit_until is null and exists (select 1 from public.qorpera_provider_connection_usage_signals as refused
			where refused.run_id = v_run.id and refused.sponsor_version = v_run.sponsor_version and refused.signal_kind = 'sign_in_refused'
				and refused.assignment_id = v_job.client_lease_id) then
			v_rate_limit_until := statement_timestamp() + interval '1 minute';
		end if;
	end if;
$new$),
	($old$			else v_signal.observed_at + interval '6 hours' end, statement_timestamp() + interval '1 minute');
$old$, $new$			else v_signal.observed_at + interval '6 hours' end, statement_timestamp() + interval '1 minute');
		if v_key is not null then
			v_until := public.qorpera_claude_key_pause_until(v_run.id, v_key, v_replaced, v_signal.resets_at is not null); end if;
$new$)) as sides(old, new);
create function public.qorpera_requeue_claude_key_work(p_binding jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_worker public.qorpera_runtime_workers%rowtype; v_targets jsonb := '[]'::jsonb; v_run public.qorpera_execution_runs%rowtype;
	v_session public.qorpera_coding_sessions%rowtype; c_step constant text := 'Waiting for the Claude API key';
	c_kept constant jsonb := '{"schema":"qorpera.claude-key-requeue/v1","state":"kept"}';
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Claude key work is the runtime''s' using errcode = '42501'; end if;
	v_worker := public.qorpera_run_worker(public.qorpera_run_binding_id(p_binding, 'runId'));
	if v_worker.id is not null then
		v_targets := jsonb_build_array(
			jsonb_build_object('rank', 5, 'tbl', 'qorpera_runtime_workers', 'key', v_worker.id::text, 'mode', 'nokeyupdate', 'required', false))
			|| case when v_worker.todo_id is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('rank', 5,
				'tbl', 'qorpera_runtime_agent_todos', 'key', v_worker.todo_id::text, 'mode', 'share', 'required', false)) end;
	end if;
	v_run := jsonb_populate_record(null::public.qorpera_execution_runs, public.qorpera_folder_tool_run(p_binding, v_targets) -> 'run');
	select * into v_worker from public.qorpera_runtime_workers where id = v_worker.id;
	if v_worker.id is null or v_worker.harness is distinct from 'claude-code' or v_worker.state <> 'active'
		or v_worker.folder_retired_at is not null
		or public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null
		or not (public.qorpera_claude_key_waits(public.qorpera_claude_worker_login_now(v_worker))
			or public.qorpera_claude_key_replaced_in(v_run.id, public.qorpera_run_binding_id(p_binding, 'leaseId'),
				public.qorpera_claude_worker_login_now(v_worker)))
		or not exists (select 1 from public.qorpera_wake_occurrences as wake where wake.id = v_worker.occurrence_id and wake.run_id = v_run.id) then
		return c_kept; end if;
	if v_worker.species = 'coding' then
		select * into v_session from public.qorpera_coding_sessions where worker_id = v_worker.id for update;
		if v_session.phase is distinct from 'running' or exists (select 1 from public.qorpera_coding_session_turns as turn
			where turn.worker_id = v_worker.id and turn.sequence = v_worker.sequence and (turn.outcome is not null or turn.submission is not null)) then
			return c_kept; end if;
		insert into public.qorpera_coding_turn_held_occurrences(worker_id, sequence, occurrence_id)
		values (v_worker.id, v_worker.sequence, v_worker.occurrence_id);
		update public.qorpera_coding_sessions set phase = case when v_worker.sequence = 1 then 'queued' else 'input_ready' end,
			lease_owner = null, lease_token = null, lease_until = null, claim_after = null, last_step = c_step, updated_at = clock_timestamp()
		where worker_id = v_worker.id;
		perform public.qorpera_coding_event(v_worker.id, v_worker.sequence, 'step', 'executor', jsonb_build_object('text', c_step,
			'reason', 'CLAUDE_KEY_HELD'));
	end if;
	update public.qorpera_runtime_workers set occurrence_id = null, updated_at = clock_timestamp(), claude_held_sequence = sequence,
		claude_held_count = case when claude_held_sequence = sequence then claude_held_count + 1 else 1 end
	where id = v_worker.id;
	return jsonb_set(c_kept, '{state}', '"waits"');
end $$;

insert into public.qorpera_native_host_calls(name, scope)
values ('qorpera_report_claude_key_use', 'binding'), ('qorpera_requeue_claude_key_work', 'binding');
select pg_temp.ckm_replace('public.qorpera_native_host_dispatch(uuid,text,text,jsonb,text)'::regprocedure,
	$old$	if not found or v_job.status <> 'leased' or v_job.job_type <> 'agent_turn' or v_job.required_capability <> 'agent_turn'
		or v_job.run_id is null
		or v_job.lease_token_sha256 is null
		or v_job.lease_expires_at is null or v_job.lease_expires_at <= clock_timestamp()
		or v_job.lease_token_sha256 <> encode(extensions.digest(convert_to(p_job_lease_token, 'utf8'), 'sha256'), 'hex') then
$old$, $new$	-- WHY: what a key has spent is owed also when its job was ended under it; that call books on the login the run opened, no more.
	if not found or v_job.job_type <> 'agent_turn' or v_job.required_capability <> 'agent_turn' or v_job.run_id is null
		or ((v_job.status <> 'leased' or v_job.lease_token_sha256 is null
				or v_job.lease_expires_at is null or v_job.lease_expires_at <= clock_timestamp()
				or v_job.lease_token_sha256 <> encode(extensions.digest(convert_to(p_job_lease_token, 'utf8'), 'sha256'), 'hex'))
			and (p_name <> 'qorpera_report_claude_key_use' or v_job.terminal_lease_token_sha256 is distinct from
				encode(extensions.digest(convert_to(p_job_lease_token, 'utf8'), 'sha256'), 'hex'))) then
$new$);

create function public.qorpera_owned_claude_key(p_login_id uuid)
returns public.qorpera_claude_keys language plpgsql security definer set search_path = '' as $$
declare v_key public.qorpera_claude_keys%rowtype;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null or p_login_id is null then
		raise exception 'Claude key is unavailable' using errcode = '42501'; end if;
	select key.* into v_key from public.qorpera_claude_keys as key
	where key.login_id = p_login_id and exists (select 1 from public.qorpera_claude_logins as login
		where login.id = key.login_id and login.owner_user_id = auth.uid() and login.status <> 'revoked') for update;
	if not found then raise exception 'Claude key is unavailable' using errcode = '42501'; end if;
	return v_key;
end $$;
create function public.qorpera_set_claude_key_cap(p_login_id uuid, p_monthly_cap_cents bigint, p_no_limit boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if (p_monthly_cap_cents is null) <> coalesce(p_no_limit, false) or p_monthly_cap_cents not between 100 and 10000000 then
		raise exception 'A monthly limit is an amount from 1 to 100,000 dollars, or no limit' using errcode = '22023'; end if;
	perform public.qorpera_owned_claude_key(p_login_id);
	update public.qorpera_claude_keys set monthly_cap_cents = p_monthly_cap_cents where login_id = p_login_id;
	perform public.qorpera_tell_claude_key_owner(p_login_id);
	perform public.qorpera_release_claude_paused_runs(p_login_id, false);
	return (select public.qorpera_claude_login_listed(login) from public.qorpera_claude_logins as login where login.id = p_login_id);
end $$;
create function public.qorpera_retry_claude_key(p_login_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_owned_claude_key(p_login_id);
	update public.qorpera_claude_keys set hold_until = null, hold_reason = null, trouble = null where login_id = p_login_id;
	perform public.qorpera_tell_claude_key_owner(p_login_id);
	perform public.qorpera_release_claude_paused_runs(p_login_id, false);
	return (select public.qorpera_claude_login_listed(login) from public.qorpera_claude_logins as login where login.id = p_login_id);
end $$;

create function public.qorpera_take_claude_key_check(p_principal_id uuid, p_capability_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_principal public.qorpera_cloud_secret_broker_principals%rowtype; v_now timestamptz := clock_timestamp(); v_check jsonb;
begin
	v_principal := public.qorpera_broker_principal(p_principal_id, p_capability_sha256);
	with next as (
		select key.login_id from public.qorpera_claude_keys as key join public.qorpera_claude_logins as login on login.id = key.login_id
		where login.principal_id = v_principal.id and login.kind = 'api_key' and login.status = 'active'
			and login.refused_version = login.version and (key.check_until is null or key.check_until < v_now)
			and (key.check_rest_until is null or key.check_rest_until < v_now)
		order by login.refused_at, login.id limit 1 for update of key skip locked
	), taken as (
		update public.qorpera_claude_keys as key set check_token = extensions.gen_random_uuid(), check_until = v_now + interval '2 minutes'
		from next where key.login_id = next.login_id returning key.login_id, key.check_token
	)
	select jsonb_build_object('claudeLoginId', login.id, 'ownerUserId', login.owner_user_id, 'keyId', login.key_id, 'version', login.version,
		'envelopeSha256', login.envelope_sha256, 'encryptedEnvelopeBase64', encode(login.encrypted_envelope, 'base64'), 'token', taken.check_token)
	into v_check from taken join public.qorpera_claude_logins as login on login.id = taken.login_id;
	return jsonb_build_object('schema', 'qorpera.claude-key-check/v1', 'check', v_check);
end $$;
create function public.qorpera_finish_claude_key_check(p_principal_id uuid, p_capability_sha256 text, p_claude_login_id uuid, p_token uuid,
	p_outcome text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_principal public.qorpera_cloud_secret_broker_principals%rowtype; v_login public.qorpera_claude_logins%rowtype;
	v_key public.qorpera_claude_keys%rowtype; v_now timestamptz := clock_timestamp(); v_state text := 'released';
begin
	v_principal := public.qorpera_broker_principal(p_principal_id, p_capability_sha256);
	if p_claude_login_id is null or p_token is null or coalesce(p_outcome, '') not in ('ok', 'refused', 'unknown') then
		raise exception 'Claude key check is invalid' using errcode = '22023'; end if;
	select * into v_login from public.qorpera_claude_logins
	where id = p_claude_login_id and principal_id = v_principal.id and kind = 'api_key';
	if not found then raise exception 'Claude key is unavailable' using errcode = '42501'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.claude_logins:' || v_login.owner_user_id::text, 0));
	select * into v_login from public.qorpera_claude_logins where id = p_claude_login_id for update;
	select * into v_key from public.qorpera_claude_keys where login_id = p_claude_login_id for update;
	if v_login.status is distinct from 'active' or v_key.check_token is distinct from p_token then
		return jsonb_build_object('schema', 'qorpera.claude-key-check-done/v1', 'state', 'stale'); end if;
	update public.qorpera_claude_keys set check_token = null, check_until = null,
		check_rest_until = case when p_outcome = 'unknown' then v_now + interval '5 minutes' end,
		checked_at = case when p_outcome = 'unknown' then checked_at else v_now end
	where login_id = v_login.id;
	if p_outcome = 'ok' then
		update public.qorpera_claude_logins set refused_version = null, refused_at = null where id = v_login.id;
		perform public.qorpera_release_claude_paused_runs(v_login.id, true);
	elsif p_outcome = 'refused' then
		update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = v_now, key_id = null, encrypted_envelope = null,
			envelope_sha256 = null
		where id = v_login.id;
		v_state := 'signed_out';
	end if;
	perform public.qorpera_tell_claude_key_owner(v_login.id);
	return jsonb_build_object('schema', 'qorpera.claude-key-check-done/v1', 'state', v_state);
end $$;

select pg_temp.ckm_replace('public.qorpera_end_unrenewed_claude_logins()'::regprocedure, sides.old, sides.new)
from (values ($old$	v_words constant text := 'Nobody signed in to this Claude login again within 7 days, so the work waiting for it ended';
$old$, $new$	v_words text;
$new$),
	($old$			continue when not pg_try_advisory_xact_lock($old$, $new$			v_words := case when exists (select 1 from public.qorpera_claude_keys as key where key.login_id = v_due.id)
				then 'This Claude API key stopped working and was not replaced within 7 days, so the work waiting for it ended'
				else 'Nobody signed in to this Claude login again within 7 days, so the work waiting for it ended' end;
			continue when not pg_try_advisory_xact_lock($new$)) as sides(old, new);
create function public.qorpera_claude_key_mark(p_binding_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when exists (select 1 from public.qorpera_claude_keys as key
		where key.login_id = public.qorpera_binding_claude_login(p_binding_id)) then '{"kind":"api_key"}'::jsonb else '{}'::jsonb end
$$;
select pg_temp.ckm_replace(target.fn, target.old, target.new)
from (values
	('public.qorpera_routine_wake_claude_notice()'::regprocedure,
		$old$when new.blocked_reason like 'Nobody signed in to this Claude login again%' then$old$,
		$new$when new.blocked_reason like 'Nobody signed in to this Claude login again%'
				or new.blocked_reason like 'This Claude API key stopped working and was not replaced%' then$new$),
	('public.qorpera_routine_wake_claude_notice()'::regprocedure, $old$'claude', v_state, 'over', true)$old$,
		$new$'claude', v_state, 'over', true) || public.qorpera_claude_key_mark(new.sponsor_binding_id)$new$),
	('public.qorpera_routine_claude_stops(public.qorpera_cloud_routines,public.qorpera_cloud_routine_versions)'::regprocedure,
		$old$		'title', p_version.title);$old$, $new$		'title', p_version.title) || public.qorpera_claude_key_mark(p_version.sponsor_binding_id);$new$),
	('public.qorpera_tell_automation_owner(uuid,boolean,timestamptz)'::regprocedure, $old$'claude', v_state),$old$,
		$new$'claude', v_state)
			|| public.qorpera_claude_key_mark(v_auto.claude_binding_id),$new$),
	('public.qorpera_company_state_index_routine(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure, $old$'claude', paid.state))$old$,
		$new$'claude', paid.state) || public.qorpera_claude_key_mark(v_pay.binding_id))$new$)) as target(fn, old, new);

drop function pg_temp.ckm_replace(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	for v_function in select fn.oid::regprocedure from pg_proc as fn where fn.pronamespace = 'public'::regnamespace
		and fn.proname in ('qorpera_claude_key_prices', 'qorpera_claude_key_cost', 'qorpera_claude_key_totals',
			'qorpera_claude_key_report_valid', 'qorpera_claude_key_month_end', 'qorpera_claude_key_capped',
			'qorpera_claude_key_held_until', 'qorpera_claude_key_waits', 'qorpera_tell_claude_key_owner', 'qorpera_claude_key_pass',
			'qorpera_claude_key_told_by_work', 'qorpera_claude_key_untold',
			'qorpera_note_claude_key_opened', 'qorpera_report_claude_key_use', 'qorpera_claude_key_held_suffix',
			'qorpera_requeue_claude_key_work', 'qorpera_claude_key_replaced_in', 'qorpera_claude_key_pause_until',
			'qorpera_owned_claude_key', 'qorpera_set_claude_key_cap', 'qorpera_retry_claude_key',
			'qorpera_take_claude_key_check', 'qorpera_finish_claude_key_check', 'qorpera_claude_key_mark') loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_function);
	end loop;
end $$;
grant execute on function public.qorpera_report_claude_key_use(jsonb,jsonb), public.qorpera_requeue_claude_key_work(jsonb) to service_role;
grant execute on function public.qorpera_set_claude_key_cap(uuid,bigint,boolean), public.qorpera_retry_claude_key(uuid) to authenticated;
grant execute on function public.qorpera_take_claude_key_check(uuid,text), public.qorpera_finish_claude_key_check(uuid,text,uuid,uuid,text)
	to qorpera_secret_broker;
