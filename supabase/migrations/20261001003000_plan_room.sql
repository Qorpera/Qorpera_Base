set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_claude_login_links') is null or to_regclass('public.qorpera_model_login_links') is null
		or to_regprocedure('public.qorpera_move_claude_login_work(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_bank_days_time_zone(uuid)') is null then
		raise exception '20261001003000 needs 20260930991000_claude_limits_and_sign_in and 20260930769000_bank_days'; end if;
end $$;

create table public.qorpera_plan_room_companies (
	profile_id uuid primary key references public.qorpera_profiles(id) on delete cascade,
	enabled_at timestamptz not null default clock_timestamp()
);

create table public.qorpera_plan_readings (
	id bigint generated always as identity primary key,
	claude_login_id uuid references public.qorpera_claude_logins(id) on delete cascade,
	model_login_id uuid references public.qorpera_model_logins(id) on delete cascade,
	login_id uuid generated always as (coalesce(claude_login_id, model_login_id)) stored,
	window_kind text not null check (window_kind in ('week', 'week_model', 'five_hour')),
	window_label text not null check (char_length(window_label) between 1 and 80),
	used_percent numeric(6, 3) not null check (used_percent between 0 and 100),
	resets_at timestamptz,
	window_started_at timestamptz,
	starts_at_zero boolean not null default false,
	read_at timestamptz not null,
	last_read_at timestamptz not null,
	readings integer not null default 1 check (readings > 0),
	check (num_nonnulls(claude_login_id, model_login_id) = 1),
	check (last_read_at >= read_at)
);
create index qorpera_plan_readings_login on public.qorpera_plan_readings(login_id, window_kind, window_label, read_at desc, id desc);
create index qorpera_plan_readings_age on public.qorpera_plan_readings(last_read_at);
create index qorpera_plan_readings_claude on public.qorpera_plan_readings(claude_login_id) where claude_login_id is not null;
create index qorpera_plan_readings_model on public.qorpera_plan_readings(model_login_id) where model_login_id is not null;

create table public.qorpera_plan_shares (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	owner_user_id uuid not null references auth.users(id) on delete cascade,
	claude_login_id uuid references public.qorpera_claude_logins(id) on delete cascade,
	model_login_id uuid references public.qorpera_model_logins(id) on delete cascade,
	login_id uuid generated always as (coalesce(claude_login_id, model_login_id)) stored,
	share_percent integer not null check (share_percent between 0 and 100),
	early boolean not null default false,
	by_day boolean not null default false,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (profile_id, login_id),
	check (num_nonnulls(claude_login_id, model_login_id) = 1)
);
create index qorpera_plan_shares_login on public.qorpera_plan_shares(login_id);
create index qorpera_plan_shares_owner on public.qorpera_plan_shares(owner_user_id);
create index qorpera_plan_shares_claude on public.qorpera_plan_shares(claude_login_id) where claude_login_id is not null;
create index qorpera_plan_shares_model on public.qorpera_plan_shares(model_login_id) where model_login_id is not null;

create table public.qorpera_plan_rooms (
	share_id uuid not null references public.qorpera_plan_shares(id) on delete cascade,
	hour timestamptz not null,
	places integer check (places >= 0),
	target numeric check (target >= 0),
	why text not null check (why in ('ready', 'learning', 'no_reading', 'share_used', 'plan_used', 'model_used')),
	speed_percent numeric check (speed_percent > 0),
	left_percent numeric check (left_percent >= 0),
	company_used_percent numeric check (company_used_percent >= 0),
	plan_used_percent numeric check (plan_used_percent between 0 and 100),
	resets_at timestamptz,
	reckoned_at timestamptz not null,
	primary key (share_id, hour)
);
create index qorpera_plan_rooms_age on public.qorpera_plan_rooms(hour);

alter table public.qorpera_plan_room_companies enable row level security;
alter table public.qorpera_plan_readings enable row level security;
alter table public.qorpera_plan_shares enable row level security;
alter table public.qorpera_plan_rooms enable row level security;
revoke all on public.qorpera_plan_room_companies, public.qorpera_plan_readings, public.qorpera_plan_shares,
	public.qorpera_plan_rooms from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_native_account_refresh_requests add column plan_reading boolean not null default false;

create function public.qorpera_plan_room_member(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_plan_room_companies as company
		join public.qorpera_profile_members as member on member.profile_id = company.profile_id
		where company.profile_id = p_profile_id and member.user_id = p_user_id
			and member.role in ('owner', 'admin', 'contributor'))
$$;

create function public.qorpera_plan_logins(p_user_id uuid)
returns table (login_id uuid, claude_login_id uuid, model_login_id uuid, principal_id uuid, live boolean)
language sql stable security definer set search_path = '' as $$
	select login.id, login.id, null::uuid, login.principal_id, login.status = 'active'
	from public.qorpera_claude_logins as login
	where login.owner_user_id = p_user_id and login.status <> 'revoked' and login.kind = 'plan'
	union all
	select login.id, null::uuid, login.id, login.principal_id, login.status = 'active'
	from public.qorpera_model_logins as login
	where login.owner_user_id = p_user_id and login.status <> 'revoked'
$$;

create function public.qorpera_plan_shares_standing(p_login_id uuid)
returns setof public.qorpera_plan_shares language sql stable security definer set search_path = '' as $$
	select share.* from public.qorpera_plan_shares as share
	where share.login_id = p_login_id
		and public.qorpera_plan_room_member(share.profile_id, share.owner_user_id)
		and exists (select 1 from public.qorpera_plan_logins(share.owner_user_id) as login where login.login_id = share.login_id)
$$;

create function public.qorpera_keep_plan_reading(p_claude_login_id uuid, p_model_login_id uuid, p_kind text, p_label text,
	p_used numeric, p_resets_at timestamptz, p_read_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_login uuid := coalesce(p_claude_login_id, p_model_login_id);
	v_length interval := case p_kind when 'five_hour' then interval '5 hours' else interval '7 days' end;
	v_last public.qorpera_plan_readings%rowtype;
	v_passed boolean;
	v_afresh boolean;
begin
	perform pg_advisory_xact_lock(hashtextextended('qorpera.plan_reading:' || v_login::text, 0));
	select reading.* into v_last from public.qorpera_plan_readings as reading
	where reading.login_id = v_login and reading.window_kind = p_kind and reading.window_label = p_label
	order by reading.read_at desc, reading.id desc limit 1;
	if v_last.id is not null and p_read_at <= v_last.last_read_at then return; end if;
	v_passed := coalesce(v_last.resets_at <= p_read_at, false);
	v_afresh := v_passed or coalesce(p_used < v_last.used_percent - 2, false)
		or coalesce(p_resets_at > v_last.resets_at + interval '1 hour', false);
	if v_last.id is not null and ((not v_afresh and p_used <= v_last.used_percent)
		or (v_afresh and not v_passed and p_used = 0 and v_last.used_percent = 0)) then
		update public.qorpera_plan_readings set last_read_at = p_read_at, readings = readings + 1,
			resets_at = coalesce(p_resets_at, resets_at),
			window_started_at = case when v_afresh then p_resets_at - v_length else window_started_at end
		where id = v_last.id;
		return;
	end if;
	insert into public.qorpera_plan_readings(claude_login_id, model_login_id, window_kind, window_label, used_percent,
		resets_at, window_started_at, starts_at_zero, read_at, last_read_at)
	values (p_claude_login_id, p_model_login_id, p_kind, p_label, p_used, p_resets_at,
		case when v_last.id is null then p_resets_at - v_length
			when not v_afresh then coalesce(v_last.window_started_at, p_resets_at - v_length)
			when v_passed then greatest(v_last.resets_at, p_resets_at - v_length)
			else v_last.last_read_at end,
		case when v_last.id is null then false when v_afresh then v_passed else v_last.starts_at_zero end,
		p_read_at, p_read_at);
end $$;

create function public.qorpera_keep_claude_plan_windows(p_login_id uuid, p_usage jsonb, p_full_reading boolean)
returns void language sql security definer set search_path = '' as $$
	select public.qorpera_keep_plan_reading(p_login_id, null,
		case item.reading ->> 'id' when 'seven_day' then 'week' when 'seven_day_model' then 'week_model' else 'five_hour' end,
		item.reading ->> 'label', (item.reading ->> 'usedPercent')::numeric, (item.reading ->> 'resetAt')::timestamptz,
		(p_usage ->> 'observedAt')::timestamptz)
	from jsonb_array_elements(p_usage -> 'windows') as item(reading)
	where p_full_reading or item.reading ->> 'id' <> 'seven_day_model'
$$;

create function public.qorpera_keep_chatgpt_plan_windows(p_login_id uuid, p_usage jsonb)
returns void language sql security definer set search_path = '' as $$
	select public.qorpera_keep_plan_reading(null, p_login_id,
		case when (item.reading ->> 'windowSeconds')::numeric = 604800 then 'week' else 'five_hour' end,
		item.reading ->> 'label', (item.reading ->> 'usedPercent')::numeric, (item.reading ->> 'resetAt')::timestamptz,
		(p_usage ->> 'observedAt')::timestamptz)
	from jsonb_array_elements(p_usage -> 'windows') as item(reading)
	where (item.reading ->> 'windowSeconds')::numeric in (604800, 18000)
$$;

create function public.qorpera_plan_reading_claude()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.kind <> 'plan' or not exists (select 1 from public.qorpera_plan_room_companies as company
		where public.qorpera_plan_room_member(company.profile_id, new.owner_user_id)) then return null; end if;
	perform public.qorpera_keep_claude_plan_windows(new.id, new.usage, new.usage_read_at is distinct from old.usage_read_at);
	return null;
exception when others then
	raise warning 'A Claude plan reading was not kept: %', sqlerrm;
	return null;
end $$;
create trigger qorpera_claude_logins_plan_reading after update of usage on public.qorpera_claude_logins
	for each row when (new.usage is not null and new.usage is distinct from old.usage)
	execute function public.qorpera_plan_reading_claude();

create function public.qorpera_plan_reading_chatgpt()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_login public.qorpera_model_logins%rowtype;
begin
	if not exists (select 1 from public.qorpera_plan_room_companies) then return null; end if;
	select login.* into v_login from public.qorpera_provider_connection_versions as version
	join public.qorpera_model_login_links as link on link.credential_capsule_id = version.credential_capsule_id
	join public.qorpera_model_logins as login on login.id = link.login_id and login.owner_user_id = link.owner_user_id
	where version.connection_id = new.connection_id and version.version = new.connection_version;
	if v_login.id is null or not exists (select 1 from public.qorpera_plan_room_companies as company
		where public.qorpera_plan_room_member(company.profile_id, v_login.owner_user_id)) then return null; end if;
	perform public.qorpera_keep_chatgpt_plan_windows(v_login.id, new.provider_account_usage);
	return null;
exception when others then
	raise warning 'A ChatGPT plan reading was not kept: %', sqlerrm;
	return null;
end $$;
create trigger qorpera_account_metadata_plan_reading
	after insert or update of provider_account_usage on public.qorpera_native_provider_account_metadata
	for each row when (new.provider_account_usage is not null) execute function public.qorpera_plan_reading_chatgpt();

create function public.qorpera_plan_follows_sign_in()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	delete from public.qorpera_plan_readings where claude_login_id = new.replaced_by;
	update public.qorpera_plan_readings set claude_login_id = new.replaced_by where claude_login_id = new.id;
	update public.qorpera_plan_shares set claude_login_id = new.replaced_by where claude_login_id = new.id;
	return null;
end $$;
create trigger qorpera_claude_logins_plan_follows after update of replaced_by on public.qorpera_claude_logins
	for each row when (old.replaced_by is null and new.replaced_by is not null)
	execute function public.qorpera_plan_follows_sign_in();

create function public.qorpera_plan_work(p_login_id uuid, p_from timestamptz, p_to timestamptz)
returns table (profile_id uuid, model text, started_at timestamptz, ended_at timestamptz)
language sql stable security definer set search_path = '' as $$
	with recursive logins as (
		select p_login_id as id
		union
		select earlier.id from logins join public.qorpera_claude_logins as earlier on earlier.replaced_by = logins.id
	), connections as (
		select link.connection_id from public.qorpera_claude_login_links as link join logins on logins.id = link.login_id
		union
		select version.connection_id from public.qorpera_model_login_links as link
		join public.qorpera_provider_connection_versions as version on version.credential_capsule_id = link.credential_capsule_id
		where link.login_id = p_login_id
	), runs as (
		select run.id, run.profile_id, public.qorpera_claude_model_now(coalesce(run.claude_model, run.model_id)) as model
		from connections
		join public.qorpera_execution_sponsor_reservations as reservation
			on reservation.provider_connection_id = connections.connection_id
		join public.qorpera_execution_runs as run on run.id = reservation.run_id
		where reservation.created_at < p_to and (reservation.status = 'reserved' or reservation.settled_at > p_from)
			and not exists (select 1 from public.qorpera_wake_occurrences as wake
				join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
				where wake.run_id = run.id and wake.source_kind = 'worker-dispatch' and worker.harness = 'claude-code'
					and worker.claude_login_id is not null)
		union all
		select wake.run_id, worker.profile_id, public.qorpera_claude_model_now(worker.claude_model)
		from logins join public.qorpera_runtime_workers as worker on worker.claude_login_id = logins.id
		join public.qorpera_wake_occurrences as wake on wake.source_id = worker.id and wake.source_kind = 'worker-dispatch'
		where worker.harness = 'claude-code' and wake.run_id is not null
	)
	select runs.profile_id, runs.model, greatest(attempt.accepted_at, p_from), least(coalesce(attempt.finished_at, p_to), p_to)
	from runs join public.qorpera_runner_assignments as attempt on attempt.run_id = runs.id
	where attempt.accepted_at < p_to and coalesce(attempt.finished_at, p_to) > p_from
$$;

create function public.qorpera_plan_edges(p_login_id uuid, p_model text, p_from timestamptz, p_to timestamptz)
returns table (window_started_at timestamptz, at timestamptz, used_percent numeric, agent_hours numeric, model_hours numeric)
language sql stable security definer set search_path = '' as $$
	with readings as (
		select reading.* from public.qorpera_plan_readings as reading
		where reading.login_id = p_login_id and reading.window_kind = 'week' and reading.window_started_at is not null
			and reading.read_at > p_from and reading.read_at <= p_to
	), edges as (
		select readings.window_started_at, readings.read_at as at, readings.used_percent from readings
		union
		select readings.window_started_at, readings.window_started_at, 0 from readings
		where readings.starts_at_zero and readings.window_started_at > p_from
	), moments as (
		select edges.at, edges.window_started_at, edges.used_percent, 0 as agents, 0 as of_model from edges
		union all
		select work.started_at, null, null, 1, (work.model is not distinct from p_model)::integer
		from public.qorpera_plan_work(p_login_id, p_from, p_to) as work
		union all
		select work.ended_at, null, null, -1, -(work.model is not distinct from p_model)::integer
		from public.qorpera_plan_work(p_login_id, p_from, p_to) as work
	), running as (
		select moments.*, extract(epoch from moments.at - lag(moments.at) over ordered) / 3600 as hours,
			sum(moments.agents) over ordered - moments.agents as before,
			sum(moments.of_model) over ordered - moments.of_model as of_model_before
		from moments
		window ordered as (order by moments.at, moments.agents, moments.of_model, moments.used_percent
			rows between unbounded preceding and current row)
	), counted as (
		select running.window_started_at, running.at, running.used_percent,
			sum(coalesce(running.hours, 0) * running.before) over ordered as agent_hours,
			sum(coalesce(running.hours, 0) * running.of_model_before) over ordered as model_hours
		from running
		window ordered as (order by running.at, running.agents, running.of_model, running.used_percent
			rows between unbounded preceding and current row)
	)
	select counted.window_started_at, counted.at, counted.used_percent, counted.agent_hours, counted.model_hours
	from counted where counted.used_percent is not null
$$;

create function public.qorpera_plan_speed(p_login_id uuid, p_model text, p_at timestamptz)
returns numeric language sql stable security definer set search_path = '' as $$
	with edges as (
		select edge.*, floor((edge.agent_hours - first_value(edge.agent_hours) over (partition by edge.window_started_at
			order by edge.at, edge.used_percent)) / 8) as block
		from public.qorpera_plan_edges(p_login_id, p_model, p_at - interval '14 days', p_at) as edge
	), corners as (
		select distinct on (edges.window_started_at, edges.block) edges.* from edges
		order by edges.window_started_at, edges.block, edges.at, edges.used_percent
	), blocks as (
		select lead(corners.used_percent) over later - corners.used_percent as used,
			lead(corners.agent_hours) over later - corners.agent_hours as hours,
			lead(corners.model_hours) over later - corners.model_hours as of_model
		from corners window later as (partition by corners.window_started_at order by corners.block)
	), ranked as (
		select chosen.speed, sum(chosen.hours) over () as total,
			sum(chosen.hours) over (order by chosen.speed rows between unbounded preceding and current row) as reached
		from (select blocks.used / blocks.hours as speed, blocks.hours, blocks.of_model,
				blocks.of_model >= blocks.hours * 0.8 as alone,
				coalesce(sum(blocks.hours) filter (where blocks.of_model >= blocks.hours * 0.8) over (), 0) as hours_alone,
				sum(blocks.of_model) over () as model_hours
			from blocks where blocks.hours > 0 and blocks.used > 0) as chosen
		where chosen.alone or (chosen.hours_alone < 30 and chosen.model_hours >= 30 and chosen.of_model > 0)
	), read as (
		select min(ranked.speed) filter (where ranked.reached >= ranked.total / 3) as low,
			min(ranked.speed) filter (where ranked.reached >= ranked.total / 2) as middle
		from ranked where ranked.total >= 30
	)
	-- WHY: the owner's own use only ever makes a stretch dearer, so the low third is the agents' alone; when the middle
	-- lies close to it nobody else used the plan, and the middle is the truer number.
	select case when read.middle <= read.low * 1.2 then read.middle else read.low end from read
$$;

create function public.qorpera_plan_hour_weight(p_at timestamptz, p_resets_at timestamptz, p_zone text, p_early boolean,
	p_by_day boolean)
returns numeric language sql stable security definer set search_path = '' as $$
	select (case when p_early and p_at < p_resets_at - interval '84 hours' then 2 else 1 end)
		* (case when p_by_day and extract(hour from p_at at time zone p_zone) >= 8 then 2 else 1 end)::numeric
$$;

create function public.qorpera_plan_places(p_left numeric, p_speed numeric, p_at timestamptz, p_resets_at timestamptz,
	p_zone text, p_early boolean, p_by_day boolean)
returns numeric language sql stable security definer set search_path = '' as $$
	with quarters as (
		select quarter.at, least(quarter.at + interval '15 minutes', p_resets_at) - greatest(quarter.at, p_at) as length
		from generate_series(date_bin(interval '15 minutes', p_at, timestamptz '2000-01-01 00:00:00Z'),
			p_resets_at, interval '15 minutes') as quarter(at)
		where quarter.at < p_resets_at
	)
	select greatest(p_left, 0) * public.qorpera_plan_hour_weight(p_at, p_resets_at, p_zone, p_early, p_by_day)
		/ (p_speed * sum(public.qorpera_plan_hour_weight(greatest(quarters.at, p_at), p_resets_at, p_zone, p_early, p_by_day)
			* extract(epoch from quarters.length) / 3600))
	from quarters
$$;

create function public.qorpera_plan_week(p_login_id uuid, p_at timestamptz)
returns table (used_percent numeric, resets_at timestamptz, started_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select case when passed.weeks > 0 then 0 else last.used_percent end,
		last.resets_at + passed.weeks * interval '7 days',
		case when passed.weeks > 0 then last.resets_at + (passed.weeks - 1) * interval '7 days' else last.window_started_at end
	from (select reading.* from public.qorpera_plan_readings as reading
		where reading.login_id = p_login_id and reading.window_kind = 'week' and reading.read_at <= p_at
		order by reading.read_at desc, reading.id desc limit 1) as last
	cross join lateral (select greatest(0,
		floor(extract(epoch from p_at - last.resets_at) / 604800) + 1)::integer as weeks) as passed
	where last.resets_at is not null and passed.weeks <= 2
$$;

create function public.qorpera_plan_model_used_up(p_login_id uuid, p_model text, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select reading.used_percent >= 100 and reading.resets_at > p_at
		from public.qorpera_plan_readings as reading
		where reading.login_id = p_login_id and reading.window_kind = 'week_model' and reading.read_at <= p_at
			and split_part(p_model, '-', 2) <> ''
			and position(split_part(p_model, '-', 2) in lower(reading.window_label)) > 0
		order by reading.read_at desc, reading.id desc limit 1), false)
$$;

create function public.qorpera_plan_reckon(p_login_id uuid, p_at timestamptz)
returns table (share_id uuid, profile_id uuid, target numeric, why text, speed_percent numeric, left_percent numeric,
	company_used_percent numeric, plan_used_percent numeric, resets_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
	v_kept constant numeric := 10;
	v_week record;
	v_hours_left numeric;
begin
	select week.* into v_week from public.qorpera_plan_week(p_login_id, p_at) as week;
	if v_week.resets_at is null then
		return query select share.id, share.profile_id, null::numeric, 'no_reading'::text, null::numeric, null::numeric,
			null::numeric, null::numeric, null::timestamptz from public.qorpera_plan_shares_standing(p_login_id) as share;
		return;
	end if;
	v_hours_left := extract(epoch from v_week.resets_at - p_at) / 3600;
	return query
	with work as materialized (
		select item.*, extract(epoch from item.ended_at - greatest(item.started_at, v_week.started_at)) / 3600 as week_hours,
			extract(epoch from item.ended_at - greatest(item.started_at, p_at - interval '3 days')) / 3600 as recent_hours,
			extract(epoch from item.ended_at - greatest(item.started_at, p_at - interval '1 day')) / 3600 as day_hours,
			extract(epoch from item.ended_at - item.started_at) / 3600 as all_hours
		from public.qorpera_plan_work(p_login_id, p_at - interval '14 days', p_at) as item
	), speeds as materialized (
		select model.name, public.qorpera_plan_speed(p_login_id, model.name, p_at) as speed
		from (select distinct work.model from work) as model(name)
	), spent as (
		select work.profile_id, sum(greatest(work.week_hours, 0)
			* coalesce(speeds.speed, (select max(known.speed) from speeds as known), 1)) as cost
		from work join speeds on speeds.name is not distinct from work.model group by work.profile_id
	), scale as (
		select case when sum(spent.cost) > 0 then least(v_week.used_percent / sum(spent.cost),
			case when exists (select 1 from speeds where speeds.speed is not null) then 1 end) else 0 end as factor
		from spent
	), shares as (
		select share.*, main.model,
			(select speeds.speed from speeds where speeds.name is not distinct from main.model and main.model is not null) as speed,
			coalesce((select spent.cost from spent where spent.profile_id = share.profile_id), 0)
				* coalesce((select scale.factor from scale), 0) as company_used,
			coalesce((select sum(greatest(work.day_hours, 0)) / 24 from work where work.profile_id = share.profile_id), 0) as agents
		from public.qorpera_plan_shares_standing(p_login_id) as share
		left join lateral (select coalesce(
			(select work.model from work where work.profile_id = share.profile_id and work.recent_hours > 0
				group by work.model order by sum(work.recent_hours) desc, work.model limit 1),
			(select work.model from work group by work.model order by sum(work.all_hours) desc, work.model limit 1)
		) as model) as main on true
	), own as (
		select shares.*, greatest(0, shares.share_percent * (100 - v_kept) / 100 - shares.company_used) as rest,
			shares.speed * v_hours_left as one_agent
		from shares
	), last_day as (
		select own.*, coalesce(v_hours_left <= 24 and own.agents < 0.5 and own.one_agent < own.rest, false) as gives from own
	), shared as (
		select last_day.*, case
			when last_day.gives and bool_or(not last_day.gives and last_day.share_percent > 0) over () then last_day.one_agent
			when not last_day.gives then last_day.rest + coalesce(sum(last_day.rest - last_day.one_agent)
				filter (where last_day.gives) over (), 0) * last_day.share_percent
				/ nullif(sum(last_day.share_percent) filter (where not last_day.gives) over (), 0)
			else last_day.rest end as wanted
		from last_day
	), granted as (
		select shared.*, coalesce(shared.wanted, shared.rest) * least(1, greatest(0, 100 - v_kept - v_week.used_percent)
			/ nullif(sum(coalesce(shared.wanted, shared.rest)) over (), 0)) as granted
		from shared
	), said as (
		select granted.*, case
			when v_week.used_percent >= 100 - v_kept then 'plan_used'
			when coalesce(granted.granted, 0) <= 0 then 'share_used'
			when public.qorpera_plan_model_used_up(p_login_id, granted.model, p_at) then 'model_used'
			when granted.speed is null then 'learning'
			else 'ready' end as why
		from granted
	)
	select said.id, said.profile_id,
		case said.why when 'ready' then public.qorpera_plan_places(said.granted, said.speed, p_at, v_week.resets_at,
				public.qorpera_bank_days_time_zone(said.profile_id), said.early, said.by_day)
			when 'learning' then 2 else 0 end,
		said.why, said.speed, coalesce(said.granted, 0), said.company_used, v_week.used_percent, v_week.resets_at
	from said;
end $$;

create function public.qorpera_step_plan_rooms(p_login_id uuid, p_at timestamptz, p_afresh uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_hour timestamptz := date_trunc('hour', p_at);
begin
	perform pg_advisory_xact_lock(hashtextextended('qorpera.plan_shares:' || p_login_id::text, 0));
	insert into public.qorpera_plan_rooms as room (share_id, hour, places, target, why, speed_percent, left_percent,
		company_used_percent, plan_used_percent, resets_at, reckoned_at)
	select reckoned.share_id, v_hour,
		case when reckoned.target is null then null
			when reckoned.why in ('share_used', 'plan_used', 'model_used') then 0
			when reckoned.why = 'learning' then 2
			when before.places is null or reckoned.share_id = p_afresh then least(64, round(reckoned.target))
			when reckoned.resets_at > before.resets_at + interval '1 hour'
				then least(before.places + before.hours, 64, round(reckoned.target))
			else greatest(before.places - before.hours, least(before.places + before.hours, 64, round(reckoned.target))) end,
		reckoned.target, reckoned.why, reckoned.speed_percent, reckoned.left_percent, reckoned.company_used_percent,
		reckoned.plan_used_percent, reckoned.resets_at, p_at
	from public.qorpera_plan_reckon(p_login_id, p_at) as reckoned
	left join lateral (select last.places, last.hour, last.resets_at, (extract(epoch from v_hour - last.hour) / 3600)::integer as hours
		from public.qorpera_plan_rooms as last where last.share_id = reckoned.share_id
		order by last.hour desc limit 1) as before on true
	where before.hour is null or before.hour < v_hour or reckoned.share_id = p_afresh
	on conflict (share_id, hour) do update set places = excluded.places, target = excluded.target, why = excluded.why,
		speed_percent = excluded.speed_percent, left_percent = excluded.left_percent,
		company_used_percent = excluded.company_used_percent, plan_used_percent = excluded.plan_used_percent,
		resets_at = excluded.resets_at, reckoned_at = excluded.reckoned_at;
end $$;

create function public.qorpera_read_plan_rooms(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_user uuid := auth.uid();
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or not exists (
		select 1 from public.qorpera_profile_members as member
		where member.profile_id = p_profile_id and member.user_id = v_user) then
		raise exception 'Plan rooms are unavailable' using errcode = '42501'; end if;
	return jsonb_build_object('schema', 'qorpera.plan-rooms/v1',
		'open', public.qorpera_plan_room_member(p_profile_id, v_user),
		'plans', case when not public.qorpera_plan_room_member(p_profile_id, v_user) then '[]'::jsonb else coalesce((
			select jsonb_agg(jsonb_build_object('loginId', login.login_id,
				'sharePercent', share.share_percent,
				'freePercent', greatest(0, 100 - coalesce((select sum(other.share_percent)
					from public.qorpera_plan_shares_standing(login.login_id) as other where other.profile_id <> p_profile_id), 0)),
				'early', coalesce(share.early, false), 'byDay', coalesce(share.by_day, false),
				'room', case when room.hour is not null then jsonb_build_object('places', room.places, 'why', room.why,
					'speedPercent', round(room.speed_percent, 3), 'leftPercent', round(room.left_percent, 1),
					'resetsAt', to_char(room.resets_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) end)
				order by login.login_id)
			from public.qorpera_plan_logins(v_user) as login
			left join public.qorpera_plan_shares as share on share.login_id = login.login_id
				and share.profile_id = p_profile_id and share.owner_user_id = v_user
			left join lateral (select last.* from public.qorpera_plan_rooms as last
				where last.share_id = share.id and last.hour > statement_timestamp() - interval '6 hours'
				order by last.hour desc limit 1) as room on true), '[]'::jsonb) end);
end $$;

create function public.qorpera_set_plan_share(p_profile_id uuid, p_login_id uuid, p_share_percent integer,
	p_early boolean default false, p_by_day boolean default false)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_user uuid := auth.uid();
	v_login record;
	v_free integer;
	v_share uuid;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null
		or not public.qorpera_plan_room_member(p_profile_id, v_user) then
		raise exception 'Plan share is unavailable' using errcode = '42501'; end if;
	select login.* into v_login from public.qorpera_plan_logins(v_user) as login where login.login_id = p_login_id;
	if v_login.login_id is null then
		raise exception 'Plan share is unavailable' using errcode = '42501'; end if;
	if p_share_percent not between 0 and 100 or p_early is null or p_by_day is null then
		raise exception 'Plan share is invalid' using errcode = '22023'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.plan_shares:' || p_login_id::text, 0));
	if p_share_percent is null then
		delete from public.qorpera_plan_shares
		where profile_id = p_profile_id and login_id = p_login_id and owner_user_id = v_user;
		return public.qorpera_read_plan_rooms(p_profile_id);
	end if;
	delete from public.qorpera_plan_shares as dormant where dormant.login_id = p_login_id and dormant.profile_id <> p_profile_id
		and not exists (select 1 from public.qorpera_plan_shares_standing(p_login_id) as standing where standing.id = dormant.id);
	select 100 - coalesce(sum(other.share_percent), 0) into v_free
	from public.qorpera_plan_shares_standing(p_login_id) as other where other.profile_id <> p_profile_id;
	if p_share_percent > v_free then
		raise exception 'The shares of one plan add up to at most 100 percent' using errcode = '23514',
			detail = greatest(v_free, 0)::text; end if;
	insert into public.qorpera_plan_shares as share (profile_id, owner_user_id, claude_login_id, model_login_id,
		share_percent, early, by_day)
	values (p_profile_id, v_user, v_login.claude_login_id, v_login.model_login_id, p_share_percent, p_early, p_by_day)
	on conflict (profile_id, login_id) do update set share_percent = excluded.share_percent, early = excluded.early,
		by_day = excluded.by_day, updated_at = clock_timestamp()
	returning share.id into v_share;
	perform public.qorpera_step_plan_rooms(p_login_id, clock_timestamp(), v_share);
	return public.qorpera_read_plan_rooms(p_profile_id);
end $$;

create function public.qorpera_begin_plan_reading(p_broker_authority_id uuid, p_broker_capability_sha256 text,
	p_capability_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_authority public.qorpera_cloud_secret_broker_authorities%rowtype;
	v_due record;
	v_request public.qorpera_native_account_refresh_requests%rowtype;
	v_login uuid;
	v_now timestamptz := clock_timestamp();
begin
	v_authority := public.qorpera_model_login_authority(p_broker_authority_id, p_broker_capability_sha256);
	if coalesce(p_capability_sha256, '') !~ '^[0-9a-f]{64}$' then
		raise exception 'plan reading is invalid' using errcode = '22023'; end if;
	delete from public.qorpera_plan_readings where last_read_at < v_now - interval '60 days';
	delete from public.qorpera_plan_rooms where hour < v_now - interval '60 days';
	for v_due in
		select login.*, identity.id as identity_id, identity.recovery_epoch, share.owner_user_id
		from public.qorpera_plan_shares as share
		cross join lateral (select owned.* from public.qorpera_plan_logins(share.owner_user_id) as owned
			where owned.login_id = share.login_id) as login
		join public.qorpera_member_compute_identities as identity on identity.profile_id = share.profile_id
			and identity.owner_user_id = share.owner_user_id and identity.ownership_kind = 'member'
			and identity.status = 'active' and identity.recovery_pending_id is null
		where share.profile_id = v_authority.profile_id and share.share_percent > 0
			and public.qorpera_plan_room_member(share.profile_id, share.owner_user_id)
			and not public.qorpera_company_execution_paused(share.profile_id)
			and login.live and login.principal_id = v_authority.principal_id
			and login.principal_id = public.qorpera_company_account_vault(share.profile_id)
			and case when login.claude_login_id is not null
				then public.qorpera_claude_sign_in_open(share.profile_id, share.owner_user_id)
				else public.qorpera_account_model_logins_enabled()
					and public.qorpera_provider_execution_enabled('openai', 'native_subscription', 'codex-cli') end
			and not exists (select 1 from public.qorpera_plan_readings as reading where reading.login_id = login.login_id
				and reading.window_kind = 'week' and reading.last_read_at > v_now - interval '55 minutes')
		order by share.id
	loop
		perform pg_advisory_xact_lock(hashtextextended('qorpera.account_refresh:' || v_due.identity_id::text, 0));
		update public.qorpera_native_account_refresh_requests set status = 'expired'
		where compute_identity_id = v_due.identity_id and status = 'pending' and expires_at <= v_now;
		continue when exists (select 1 from public.qorpera_native_account_refresh_requests as recent
			where (recent.compute_identity_id = v_due.identity_id and recent.status = 'pending')
				or (recent.created_at > v_now - interval '55 minutes' and case when v_due.claude_login_id is not null
					then recent.claude_login_id = v_due.claude_login_id and recent.claude_usage
					else recent.compute_identity_id = v_due.identity_id and recent.claude_login_id is null end));
		insert into public.qorpera_native_account_refresh_requests(profile_id, client_request_id, compute_identity_id,
			requested_by_user_id, capability_sha256, compute_recovery_epoch, status, created_at, expires_at,
			claude_login_id, claude_usage, plan_reading)
		values (v_authority.profile_id, extensions.gen_random_uuid(), v_due.identity_id, v_due.owner_user_id,
			p_capability_sha256, v_due.recovery_epoch, 'pending', v_now, v_now + interval '5 minutes',
			v_due.claude_login_id, v_due.claude_login_id is not null, true)
		returning * into v_request;
		return jsonb_build_object('schema', 'qorpera.plan-reading/v1',
			'request', public.qorpera_native_account_refresh_json(v_request));
	end loop;
	for v_login in
		select distinct share.login_id from public.qorpera_plan_shares as share
		where share.profile_id = v_authority.profile_id
			and exists (select 1 from public.qorpera_plan_shares_standing(share.login_id) as standing where standing.id = share.id)
			and not exists (select 1 from public.qorpera_plan_rooms as room
				where room.share_id = share.id and room.hour >= date_trunc('hour', v_now))
		order by share.login_id
	loop
		perform public.qorpera_step_plan_rooms(v_login, v_now);
	end loop;
	return jsonb_build_object('schema', 'qorpera.plan-reading/v1', 'request', null);
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_record_claude_login_read(uuid,text,uuid,text,jsonb,jsonb,jsonb)', '1',
			E'\tif p_reset is not null then\n\t\tv_outcome := p_reset ->> ''outcome'';',
			E'\tif v_request.plan_reading then\n'
			|| E'\t\tif p_usage is not null then perform public.qorpera_keep_claude_plan_windows(v_login.id, p_usage, true); end if;\n'
			|| E'\t\treturn jsonb_build_object(''schema'', ''qorpera.claude-login-read-recorded/v1'', ''requestId'', v_request.id);\n'
			|| E'\tend if;\n'
			|| E'\tif p_reset is not null then\n\t\tv_outcome := p_reset ->> ''outcome'';'],
		array['public.qorpera_record_model_login_account_metadata(uuid,text,uuid,text,uuid,uuid,bigint,text,jsonb,text)', '1',
			E'\tinsert into public.qorpera_native_provider_account_metadata(',
			E'\tif v_request.plan_reading then\n'
			|| E'\t\tif p_provider_account_usage is not null and exists (select 1 from public.qorpera_model_logins as login\n'
			|| E'\t\t\twhere login.id = p_login_id and login.owner_user_id is not null) then\n'
			|| E'\t\t\tperform public.qorpera_keep_chatgpt_plan_windows(p_login_id, p_provider_account_usage); end if;\n'
			|| E'\t\treturn true;\n'
			|| E'\tend if;\n'
			|| E'\tinsert into public.qorpera_native_provider_account_metadata('],
		array['public.qorpera_complete_model_login_account_refresh(uuid,text,uuid,text)', '1',
			'perform public.qorpera_release_paused_runs_with_room(v_request.compute_identity_id);',
			'if not v_request.plan_reading then perform public.qorpera_release_paused_runs_with_room(v_request.compute_identity_id); end if;'],
		array['public.qorpera_begin_native_account_refresh(uuid,uuid,text)', '1',
			'previous.claude_login_id is null', 'previous.claude_login_id is null and not previous.plan_reading'],
		array['public.qorpera_get_native_account_refresh(uuid)', '1',
			'r.claude_login_id is null', 'r.claude_login_id is null and not r.plan_reading'],
		array['public.qorpera_begin_model_login_usage_recheck(uuid,text,text)', '2',
			'recent.claude_login_id is null)', 'recent.claude_login_id is null and not recent.plan_reading)'],
		array['public.qorpera_take_claude_login_renewal(uuid,text,uuid,text)', '1',
			'where request.claude_login_id = login.id', 'where not request.plan_reading and request.claude_login_id = login.id']];
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][3], ''))) / length(v_patches[v_i][3]);
		if v_count <> v_patches[v_i][2]::integer then
			raise exception '20261001003000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][3], v_patches[v_i][4]);
	end loop;
end $$;

create function public.qorpera_plan_foretold(p_login_id uuid, p_span interval default interval '3 days')
returns table (from_at timestamptz, to_at timestamptz, model text, agent_hours numeric, speed_percent numeric,
	foretold_percent numeric, real_percent numeric, off_percent numeric, within_a_fifth boolean)
language sql stable security definer set search_path = '' as $$
	with starts as (
		select start.at, (select work.model from public.qorpera_plan_work(p_login_id, start.at - interval '3 days', start.at) as work
			group by work.model order by sum(work.ended_at - work.started_at) desc, work.model limit 1) as model
		from generate_series(date_trunc('hour', statement_timestamp()) - p_span - interval '27 days',
			date_trunc('hour', statement_timestamp()) - p_span, interval '1 day') as start(at)
	), known as (
		select starts.*, public.qorpera_plan_speed(p_login_id, starts.model, starts.at) as speed from starts
	), measured as (
		select known.*,
			(select coalesce(sum(extract(epoch from work.ended_at - work.started_at)) / 3600, 0)
				from public.qorpera_plan_work(p_login_id, known.at, known.at + p_span) as work) as hours,
			(select sum(greatest(0, reached.used - coalesce(reached.before, 0))) from (
				select max(reading.used_percent) as used,
					(select max(earlier.used_percent) from public.qorpera_plan_readings as earlier
						where earlier.login_id = p_login_id and earlier.window_kind = 'week'
							and earlier.window_started_at = reading.window_started_at and earlier.read_at <= known.at) as before
				from public.qorpera_plan_readings as reading
				where reading.login_id = p_login_id and reading.window_kind = 'week'
					and reading.read_at > known.at and reading.read_at <= known.at + p_span
				group by reading.window_started_at) as reached) as used
		from known where known.speed is not null
	)
	select measured.at, measured.at + p_span, measured.model, round(measured.hours, 1), round(measured.speed, 3),
		round(measured.hours * measured.speed, 1), round(measured.used, 1),
		round(100 * (measured.hours * measured.speed / nullif(measured.used, 0) - 1), 0),
		abs(measured.hours * measured.speed - measured.used) <= measured.used / 5
	from measured order by measured.at
$$;

revoke all on function public.qorpera_plan_room_member(uuid, uuid), public.qorpera_plan_logins(uuid),
	public.qorpera_plan_shares_standing(uuid),
	public.qorpera_keep_plan_reading(uuid, uuid, text, text, numeric, timestamptz, timestamptz),
	public.qorpera_keep_claude_plan_windows(uuid, jsonb, boolean), public.qorpera_keep_chatgpt_plan_windows(uuid, jsonb),
	public.qorpera_plan_reading_claude(), public.qorpera_plan_reading_chatgpt(), public.qorpera_plan_follows_sign_in(),
	public.qorpera_plan_work(uuid, timestamptz, timestamptz),
	public.qorpera_plan_edges(uuid, text, timestamptz, timestamptz), public.qorpera_plan_speed(uuid, text, timestamptz),
	public.qorpera_plan_hour_weight(timestamptz, timestamptz, text, boolean, boolean),
	public.qorpera_plan_places(numeric, numeric, timestamptz, timestamptz, text, boolean, boolean),
	public.qorpera_plan_week(uuid, timestamptz), public.qorpera_plan_model_used_up(uuid, text, timestamptz),
	public.qorpera_plan_reckon(uuid, timestamptz), public.qorpera_step_plan_rooms(uuid, timestamptz, uuid),
	public.qorpera_read_plan_rooms(uuid), public.qorpera_set_plan_share(uuid, uuid, integer, boolean, boolean),
	public.qorpera_begin_plan_reading(uuid, text, text), public.qorpera_plan_foretold(uuid, interval)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_plan_rooms(uuid),
	public.qorpera_set_plan_share(uuid, uuid, integer, boolean, boolean) to authenticated;
grant execute on function public.qorpera_begin_plan_reading(uuid, text, text) to qorpera_secret_broker;
