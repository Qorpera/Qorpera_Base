set local lock_timeout = '3s';

create table public.qorpera_login_outcomes (
	login uuid primary key,
	owner_user_id uuid not null references auth.users(id) on delete cascade,
	refused_at timestamptz,
	refusal text,
	worked_at timestamptz,
	check ((refused_at is null) = (refusal is null))
);
alter table public.qorpera_login_outcomes enable row level security;
revoke all on public.qorpera_login_outcomes from public, anon, authenticated, service_role;
comment on table public.qorpera_login_outcomes is
	'20261001506000: when the provider last refused a run because of the login that paid, and when a run on it last ended well. '
	'A refusal of a model says nothing about the login and is not kept here.';

create function public.qorpera_connection_login(p_connection_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_claude_login_now(public.qorpera_connection_claude_login(connection.id)),
		(select (public.qorpera_capsule_model_login(version.credential_capsule_id)).id from public.qorpera_provider_connection_versions as version
			where version.connection_id = connection.id order by version.version desc limit 1), connection.id)
	from public.qorpera_provider_connections as connection where connection.id = p_connection_id
$$;

create function public.qorpera_login_refusal(p_run_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select refused.name from public.qorpera_run_provider_refusal(p_run_id) as refused(name)
	where refused.name not in ('model_not_allowed', 'key_no_access')
$$;

create function public.qorpera_fill_login_outcomes(p_from timestamptz)
returns void language sql security definer set search_path = '' as $$
	with paid as materialized (
		select connection.id, connection.owner_user_id, public.qorpera_connection_login(connection.id) as login
		from public.qorpera_provider_connections as connection where connection.owner_user_id is not null
	), ended as (
		select paid.login, paid.owner_user_id, job.status, job.finished_at,
			case when job.status = 'failed' then public.qorpera_login_refusal(run.id) end as refusal
		from public.qorpera_runner_jobs as job
		join public.qorpera_execution_runs as run on run.id = job.run_id
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = run.sponsor_binding_id and sponsor.version = run.sponsor_version
		join paid on paid.id = sponsor.provider_connection_id
		where job.status in ('completed', 'failed') and job.finished_at >= p_from
	)
	insert into public.qorpera_login_outcomes as told (login, owner_user_id, refused_at, refusal, worked_at)
	select ended.login, (array_agg(ended.owner_user_id))[1], max(ended.finished_at) filter (where ended.refusal is not null),
		(array_agg(ended.refusal order by ended.finished_at desc) filter (where ended.refusal is not null))[1],
		max(ended.finished_at) filter (where ended.status = 'completed')
	from ended where ended.status = 'completed' or ended.refusal is not null group by ended.login
	on conflict (login) do update set refused_at = greatest(told.refused_at, excluded.refused_at),
		refusal = coalesce(excluded.refusal, told.refusal), worked_at = greatest(told.worked_at, excluded.worked_at)
$$;
-- WHY: filled before the check-ins are locked below, since reading every run takes a while; the runs that end meanwhile are read last.
select public.qorpera_fill_login_outcomes('-infinity');

create table public.qorpera_login_troubles_left (
	user_id uuid not null references auth.users(id) on delete cascade,
	login uuid not null,
	mark text not null check (char_length(mark) between 1 and 200),
	left_at timestamptz not null default clock_timestamp(),
	primary key (user_id, login, mark)
);
alter table public.qorpera_login_troubles_left enable row level security;
revoke all on public.qorpera_login_troubles_left from public, anon, authenticated, service_role;
comment on table public.qorpera_login_troubles_left is
	'20261001506000: the trouble of a login its owner has answered with "Leave them off" while a check-in had yet to stop: '
	'not told again until one stops.';

alter table public.qorpera_surface_automations
	add column chatgpt_connection_id uuid references public.qorpera_provider_connections(id) on delete set null,
	add column turned_off_by uuid references auth.users(id) on delete set null;

create function public.qorpera_surface_automation_turned_off()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.enabled then new.turned_off_by := null;
	elsif old.enabled and auth.uid() is not null then new.turned_off_by := auth.uid(); end if;
	return new;
end $$;
create trigger qorpera_surface_automation_turned_off before update of enabled on public.qorpera_surface_automations
	for each row execute function public.qorpera_surface_automation_turned_off();

create function public.qorpera_note_login_outcome(p_run_id uuid, p_status text)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '1s' as $$
declare v_refusal text := case when p_status <> 'completed' then public.qorpera_login_refusal(p_run_id) end;
begin
	if p_status <> 'completed' and v_refusal is null then return; end if;
	insert into public.qorpera_login_outcomes as told (login, owner_user_id, refused_at, refusal, worked_at)
	select public.qorpera_connection_login(connection.id), connection.owner_user_id, case when v_refusal is not null then ended.at end, v_refusal,
		case when v_refusal is null then ended.at end
	from public.qorpera_execution_runs as run
	join public.qorpera_runner_jobs as job on job.id = run.job_id
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = run.sponsor_binding_id and sponsor.version = run.sponsor_version
	join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id and connection.owner_user_id is not null
	cross join lateral (select coalesce(job.finished_at, clock_timestamp()) as at) as ended where run.id = p_run_id
	on conflict (login) do update set refused_at = greatest(told.refused_at, excluded.refused_at),
		refusal = coalesce(excluded.refusal, told.refusal), worked_at = greatest(told.worked_at, excluded.worked_at);
exception when others then
	-- WHY: a run must always be able to end, even when what it says about its login cannot be written.
	raise warning '20261001506000: what run % says about its login was not kept: % (%)', p_run_id, sqlerrm, sqlstate;
end $$;

create function public.qorpera_login_signed_in_at(p_login uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest((select login.created_at from public.qorpera_claude_logins as login where login.id = p_login),
		(select max(version.created_at) from public.qorpera_model_login_versions as version where version.login_id = p_login and version.origin = 'sign_in'))
$$;

create function public.qorpera_login_proved_at(p_login uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest(public.qorpera_login_signed_in_at(p_login),
		(select told.worked_at from public.qorpera_login_outcomes as told where told.login = p_login))
$$;

create function public.qorpera_login_refused(p_login uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select told.refused_at > coalesce(public.qorpera_login_proved_at(p_login), '-infinity')
		from public.qorpera_login_outcomes as told where told.login = p_login), false)
$$;

create function public.qorpera_login_accepted(p_login uuid, p_connection_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select not public.qorpera_login_refused(p_login) and coalesce(
		public.qorpera_login_proved_at(p_login) > statement_timestamp() - interval '7 days'
		or greatest((select login.usage_read_at from public.qorpera_claude_logins as login where login.id = p_login),
			(select key.checked_at from public.qorpera_claude_keys as key where key.login_id = p_login and key.trouble is null),
			(select max((reading.provider_account_usage ->> 'observedAt')::timestamptz)
				from public.qorpera_native_provider_account_metadata as reading where reading.connection_id = p_connection_id))
			> statement_timestamp() - interval '1 day', false)
$$;

create function public.qorpera_login_json(p_login uuid, p_connection_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when p_login is null then '{"login":null,"provider":null,"kind":"plan","account":null}'::jsonb else coalesce(
		(select jsonb_build_object('login', login.id, 'provider', 'claude', 'kind', case login.kind when 'api_key' then 'api_key' else 'plan' end,
				'account', case login.kind when 'api_key' then (select key.key_hint from public.qorpera_claude_keys as key where key.login_id = login.id)
					else login.provider_account_email end)
			from public.qorpera_claude_logins as login where login.id = p_login),
		(select jsonb_build_object('login', p_login, 'provider', case connection.provider when 'anthropic' then 'claude' else 'chatgpt' end,
				'kind', 'plan', 'account', coalesce(
					(select login.provider_account_email from public.qorpera_model_logins as login where login.id = p_login),
					(select version.provider_account_email from public.qorpera_provider_connection_versions as version
						where version.connection_id = connection.id order by version.version desc limit 1)))
			from public.qorpera_provider_connections as connection where connection.id = p_connection_id)) end
$$;

create function public.qorpera_surface_automation_chatgpt_sponsor(p_automation public.qorpera_surface_automations)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('sponsorBindingId', live.binding_id, 'sponsorVersion', live.sponsor_version,
			'computeIdentityId', live.compute_identity_id)
		from public.qorpera_eligible_member_accounts(p_automation.profile_id, p_automation.owner_user_id) as live
		where live.connection_id = p_automation.chatgpt_connection_id),
		public.qorpera_surface_resolve_sponsor(p_automation.profile_id, p_automation.owner_user_id))
$$;

create function public.qorpera_member_working_logins(p_profile_id uuid, p_user_id uuid)
returns table (login uuid, connection_id uuid, kind text) language sql stable security definer set search_path = '' as $$
	select login.id, null::uuid, case login.kind when 'api_key' then 'api_key' else 'plan' end
	from public.qorpera_claude_logins as login
	where login.owner_user_id = p_user_id and login.status = 'active' and login.replaced_by is null
		and public.qorpera_active_bundle_claude_engine()
		and (login.kind <> 'api_key' or public.qorpera_active_bundle_claude_keys() and public.qorpera_claude_key_hold(login.id) is null)
		and login.principal_id = public.qorpera_company_account_vault(p_profile_id)
		and public.qorpera_claude_login_open_here(login.id, p_profile_id)
		and public.qorpera_claude_login_used_up_until(login) is null and public.qorpera_login_accepted(login.id, null)
	union all
	select working.login, working.connection_id, 'plan' from (
		select distinct on (named.login) named.login, live.connection_id
		from public.qorpera_eligible_member_accounts(p_profile_id, p_user_id) as live
		cross join lateral (select public.qorpera_connection_login(live.connection_id) as login) as named
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = live.binding_id
			and sponsor.version = live.sponsor_version and sponsor.allow_autonomous
		join public.qorpera_provider_connection_versions as paid on paid.connection_id = sponsor.provider_connection_id
			and paid.version = sponsor.provider_connection_version and paid.authorization_state = 'active' and paid.allow_autonomous
		where not exists (select 1 from public.qorpera_model_logins as signed where signed.id = named.login and signed.status <> 'active')
		order by named.login, live.remaining desc) as working
	where public.qorpera_login_accepted(working.login, working.connection_id)
$$;

create function public.qorpera_check_in_refusal(p_automation public.qorpera_surface_automations, p_login uuid,
	out refusal text, out model text, out stands boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
	v_routine public.qorpera_cloud_routines%rowtype;
	v_run public.qorpera_execution_runs%rowtype;
	v_at timestamptz;
begin
	select * into v_routine from public.qorpera_cloud_routines where id = p_automation.routine_id;
	if coalesce(v_routine.provider_refusals, 0) = 0 or p_login is null
		or public.qorpera_connection_login(v_routine.provider_refused_connection_id) is distinct from p_login then stands := false; return; end if;
	refusal := v_routine.provider_refusal;
	select run.* into v_run from public.qorpera_wake_occurrences as wake
	join public.qorpera_execution_runs as run on run.id = wake.run_id
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'failed'
	where wake.routine_id = v_routine.id and public.qorpera_run_provider_refusal(run.id) is not null order by job.finished_at desc limit 1;
	select job.finished_at into v_at from public.qorpera_runner_jobs as job where job.id = v_run.job_id;
	v_at := coalesce(v_at, v_routine.provider_refused_since);
	if refusal not in ('model_not_allowed', 'key_no_access') then
		stands := greatest(v_at, (select told.refused_at from public.qorpera_login_outcomes as told where told.login = p_login))
			> coalesce(public.qorpera_login_proved_at(p_login), '-infinity');
		return;
	end if;
	if public.qorpera_login_signed_in_at(p_login) > v_at then refusal := null; stands := false; return; end if;
	model := v_run.model_id;
	-- WHY: asked of the refused run itself, this answers with the model the check-in would take now.
	stands := model is null or public.qorpera_claude_run_choice(v_run) ->> 'model' is not distinct from model;
end $$;

create function public.qorpera_login_troubles(p_user_id uuid)
returns table (automation_id uuid, profile_id uuid, company text, title text, login uuid, connection_id uuid, trouble text,
	refusal text, model text, times integer, until timestamptz, mark text, stopped boolean)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
	v_row record;
	v_paid jsonb;
	v_waits boolean;
	v_read_for uuid;
	v_unpinned uuid;
	v_room boolean;
	v_refusal record;
begin
	for v_row in select automation.id, automation.profile_id, company.name as company, automation.title, automation.enabled,
			automation.status, automation.target_surface_slug, automation.claude_binding_id, automation.chatgpt_connection_id,
			automation.next_run_at, automation as itself, routine.id as routine_id, routine.current_version, routine.provider_refusals,
			routine.provider_refusal, routine.provider_refused_since, routine.provider_refused_connection_id
		from public.qorpera_surface_automations as automation
		join public.qorpera_profile_members as member on member.profile_id = automation.profile_id and member.user_id = p_user_id
			and member.role in ('owner', 'admin', 'contributor')
		join public.qorpera_profiles as company on company.id = automation.profile_id
		left join public.qorpera_cloud_routines as routine on routine.id = automation.routine_id
		where automation.owner_user_id = p_user_id and (automation.enabled
				or (routine.status = 'paused' and routine.pause_reason = 'provider_refused'))
			and not public.qorpera_company_deleting(automation.profile_id)
		order by automation.profile_id, automation.id
	loop
		automation_id := v_row.id; profile_id := v_row.profile_id; company := v_row.company; title := v_row.title;
		login := null; connection_id := null; trouble := null; refusal := null; model := null; times := null; until := null; mark := null; stopped := false;
		if not v_row.enabled then
			stopped := true; mark := 'refused:' || extract(epoch from v_row.provider_refused_since);
			select connection.id into connection_id from public.qorpera_provider_connections as connection
			where connection.id = v_row.provider_refused_connection_id and connection.owner_user_id = p_user_id;
			if connection_id is null then trouble := 'no_login'; mark := 'no_login'; return next; continue; end if;
			login := public.qorpera_connection_login(connection_id);
			select * into v_refusal from public.qorpera_check_in_refusal(v_row.itself, login);
			trouble := case when v_refusal.stands then 'refused' else 'works_again' end;
			refusal := v_refusal.refusal; model := v_refusal.model; times := v_row.provider_refusals;
			return next;
			continue;
		end if;
		continue when public.qorpera_company_execution_paused(v_row.profile_id);
		v_waits := v_row.status = 'needs_attention' or exists (select 1 from public.qorpera_wake_occurrences as wake
			left join public.qorpera_execution_runs as run on run.id = wake.run_id
			left join public.qorpera_runner_jobs as job on job.id = run.job_id
			where wake.routine_id = v_row.routine_id and wake.wake_kind = 'routine' and (wake.status = 'queued'
				and wake.not_before <= statement_timestamp() or wake.status = 'materialized' and job.status = 'queued'));
		if v_row.claude_binding_id is not null then
			v_paid := public.qorpera_claude_binding_state(v_row.profile_id, v_row.claude_binding_id);
			connection_id := public.qorpera_sponsor_binding_connection(v_row.claude_binding_id);
			login := public.qorpera_connection_login(connection_id);
			if v_paid ->> 'state' = 'sign_in' then
				select 'signed_out', 'signed_out:' || extract(epoch from own.needs_sign_in_at) into trouble, mark
				from public.qorpera_claude_logins as own where own.id = qorpera_login_troubles.login and own.status = 'needs_sign_in';
			elsif v_paid ->> 'state' = 'ended' and not (public.qorpera_claude_same_kind(v_row.claude_binding_id, p_user_id)
				and public.qorpera_member_claude_may_pay(v_row.profile_id, p_user_id)) then
				trouble := 'signed_out'; mark := 'signed_out:ended';
			elsif v_paid ->> 'state' = 'used_up' then
				trouble := 'used_up'; until := (v_paid ->> 'resetsAt')::timestamptz;
			end if;
		elsif v_row.target_surface_slug is null then
			if v_read_for is distinct from v_row.profile_id then
				v_read_for := v_row.profile_id;
				v_unpinned := public.qorpera_sponsor_binding_connection((public.qorpera_surface_resolve_sponsor(v_row.profile_id, p_user_id)
					->> 'sponsorBindingId')::uuid);
				v_room := exists (select 1 from public.qorpera_eligible_member_accounts(v_row.profile_id, p_user_id));
			end if;
			connection_id := case when v_row.chatgpt_connection_id is null then v_unpinned else public.qorpera_sponsor_binding_connection(
				(public.qorpera_surface_automation_chatgpt_sponsor(v_row.itself) ->> 'sponsorBindingId')::uuid) end;
			if connection_id is not null then
				login := public.qorpera_connection_login(connection_id);
				select 'signed_out', 'signed_out:' || own.current_version into trouble, mark
				from public.qorpera_model_logins as own where own.id = qorpera_login_troubles.login and own.status = 'needs_sign_in';
				if trouble is null and not v_room then
					trouble := 'used_up'; until := public.qorpera_native_account_resets_at(connection_id);
				end if;
			elsif v_waits then
				select connection.id, case when connection.owner_user_id = p_user_id then 'signed_out' else 'no_login' end into connection_id, trouble
				from public.qorpera_cloud_routine_versions as version
				join public.qorpera_provider_connections as connection
					on connection.id = public.qorpera_sponsor_binding_connection(version.sponsor_binding_id)
				where version.routine_id = v_row.routine_id and version.version = v_row.current_version;
				mark := trouble || ':ended';
				if trouble = 'signed_out' then login := public.qorpera_connection_login(connection_id); else connection_id := null; end if;
			end if;
		end if;
		if trouble is null and v_row.provider_refusals > 0 then
			select * into v_refusal from public.qorpera_check_in_refusal(v_row.itself, login);
			if v_refusal.stands then
				trouble := 'refused'; refusal := v_refusal.refusal; model := v_refusal.model; times := v_row.provider_refusals;
				mark := 'refused:' || extract(epoch from v_row.provider_refused_since);
			end if;
		elsif trouble = 'used_up' then
			mark := 'used_up:' || coalesce(date_trunc('hour', until)::text, 'open');
			continue when not v_waits and (until is null or v_row.next_run_at is null or v_row.next_run_at >= until);
		end if;
		continue when trouble is null;
		stopped := v_waits and trouble <> 'refused';
		return next;
	end loop;
end $$;

create function public.qorpera_list_login_troubles()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_user uuid := auth.uid();
begin
	if auth.role() is distinct from 'authenticated' or v_user is null then
		raise exception 'Sign in to read what your logins hold up' using errcode = '42501'; end if;
	return (with rows as materialized (select * from public.qorpera_login_troubles(v_user)), offers as materialized (
		select companies.profile_id, offer.login, offer.kind, public.qorpera_login_json(offer.login, offer.connection_id) as told
		from (select distinct rows.profile_id from rows) as companies
		cross join lateral public.qorpera_member_working_logins(companies.profile_id, v_user) as offer
	), logins as (
		select rows.login, (array_agg(rows.connection_id order by rows.stopped desc, rows.automation_id))[1] as connection_id,
			case when bool_or(rows.trouble = 'no_login') then 'no_login' when bool_or(rows.trouble = 'signed_out') then 'signed_out'
				when bool_or(rows.trouble = 'used_up') then 'used_up' when bool_or(rows.trouble = 'refused') then 'refused' else 'works_again' end as trouble,
			(array_agg(rows.refusal order by rows.times desc nulls last))[1] as refusal, max(rows.times) as times, max(rows.until) as until,
			rows.model, bool_or(rows.stopped) as stopped, min(rows.mark) filter (where not rows.stopped) as mark
		from rows group by rows.login, rows.model
	)
	select jsonb_build_object('schema', 'qorpera.login-troubles/v1', 'logins', coalesce(jsonb_agg(
		public.qorpera_login_json(logins.login, logins.connection_id) || jsonb_build_object('trouble', logins.trouble, 'refusal', logins.refusal, 'model', logins.model,
			'times', logins.times, 'until', logins.until, 'checkIns', (
				select jsonb_agg(jsonb_build_object('automationId', rows.automation_id, 'companyId', rows.profile_id, 'company', rows.company,
					'title', rows.title, 'routineId', automation.routine_id, 'stopped', rows.stopped, 'offers', coalesce((
						select jsonb_agg(offers.told order by offers.kind = 'api_key', offers.login) from offers
						where offers.profile_id = rows.profile_id and automation.target_surface_slug is null
							and (offers.login is distinct from rows.login or rows.trouble = 'works_again')), '[]'::jsonb))
					order by rows.stopped desc, rows.company, rows.title, rows.automation_id)
				from rows join public.qorpera_surface_automations as automation on automation.id = rows.automation_id
				where rows.login is not distinct from logins.login and rows.model is not distinct from logins.model))
		order by logins.stopped desc, logins.login, logins.model), '[]'::jsonb))
	from logins where logins.stopped or not exists (select 1 from public.qorpera_login_troubles_left as answered
		where answered.user_id = v_user and answered.login = logins.login and answered.mark = logins.mark));
end $$;

create function public.qorpera_continue_check_ins(p_automation_ids uuid[], p_login uuid, p_paid_by_the_use boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid := auth.uid();
	v_row record;
	v_company uuid;
	v_offer record;
	v_binding uuid;
	v_done uuid[] := '{}';
begin
	if auth.role() is distinct from 'authenticated' or v_user is null then
		raise exception 'Sign in to choose who pays for a check-in' using errcode = '42501'; end if;
	if p_login is null or coalesce(cardinality(p_automation_ids), 0) not between 1 and 100 or array_position(p_automation_ids, null) is not null then
		raise exception 'Check-ins and the login they go on with are required' using errcode = '22023'; end if;
	if p_paid_by_the_use is not true and exists (select 1 from public.qorpera_claude_logins as login where login.id = p_login
		and login.owner_user_id = v_user and login.kind = 'api_key') then
		raise exception 'An API key costs money for each use, so it is chosen by itself' using errcode = '22023'; end if;
	perform 1 from public.qorpera_surface_automations as automation where automation.id = any(p_automation_ids)
		and automation.owner_user_id = v_user and automation.target_surface_slug is null order by automation.id for update;
	for v_row in select rows.automation_id, rows.profile_id, rows.stopped, automation.routine_id from public.qorpera_login_troubles(v_user) as rows
		join public.qorpera_surface_automations as automation on automation.id = rows.automation_id and automation.target_surface_slug is null
		where rows.automation_id = any(p_automation_ids) and (rows.login is distinct from p_login or rows.trouble = 'works_again')
		order by rows.profile_id, rows.automation_id
	loop
		if v_company is distinct from v_row.profile_id then
			v_company := v_row.profile_id; v_binding := null;
			perform public.qorpera_assert_surface_member(v_company, true);
			select * into v_offer from public.qorpera_member_working_logins(v_company, v_user) as offer where offer.login = p_login;
			if v_offer.login is not null and v_offer.connection_id is null then
				perform public.qorpera_link_member_claude_login(v_company, v_user, p_login);
				select binding.id into v_binding from public.qorpera_claude_login_links as link
				join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
				join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
					and binding.profile_id = v_company and binding.created_by_user_id = v_user and binding.status = 'active'
				where link.profile_id = v_company and link.login_id = p_login and link.owner_user_id = v_user
				order by sponsor.created_at, binding.id limit 1;
				if public.qorpera_claude_binding_state(v_company, v_binding) ->> 'state' is distinct from 'ok' then v_binding := null; end if;
			end if;
		end if;
		continue when coalesce(v_offer.connection_id, v_binding) is null;
		update public.qorpera_surface_automations set enabled = true, status = 'idle', claude_binding_id = v_binding,
			chatgpt_connection_id = v_offer.connection_id,
			claude_model = case when v_binding is not null then claude_model end,
			claude_effort = case when v_binding is not null then claude_effort end,
			next_run_at = case when v_row.stopped then clock_timestamp() else next_run_at end, updated_at = clock_timestamp()
		where id = v_row.automation_id;
		if v_row.routine_id is not null then
			update public.qorpera_cloud_routines set status = 'active', pause_reason = null, provider_refusals = 0, provider_refused_since = null,
				provider_refused_connection_id = null, provider_refusal = null, updated_at = clock_timestamp()
			where id = v_row.routine_id and status <> 'retired';
			perform public.qorpera_end_left_routine_runs(v_row.routine_id,
				coalesce(v_offer.connection_id, public.qorpera_sponsor_binding_connection(v_binding)));
		end if;
		v_done := v_done || v_row.automation_id;
	end loop;
	return public.qorpera_list_login_troubles() || jsonb_build_object('continued', to_jsonb(v_done));
end $$;

create function public.qorpera_leave_check_ins_off(p_automation_ids uuid[], p_login uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid := auth.uid();
	v_stopped uuid[];
begin
	if auth.role() is distinct from 'authenticated' or v_user is null then
		raise exception 'Sign in to leave a check-in off' using errcode = '42501'; end if;
	if p_automation_ids is null or cardinality(p_automation_ids) > 100 then
		raise exception 'The check-ins of one login are required' using errcode = '22023'; end if;
	perform 1 from public.qorpera_surface_automations as automation where automation.id = any(p_automation_ids)
		and automation.owner_user_id = v_user order by automation.id for update;
	v_stopped := array(select rows.automation_id from public.qorpera_login_troubles(v_user) as rows
		where rows.login is not distinct from p_login and rows.stopped and rows.automation_id = any(p_automation_ids));
	insert into public.qorpera_login_troubles_left(user_id, login, mark)
	select v_user, p_login, min(rows.mark) from public.qorpera_login_troubles(v_user) as rows where rows.login = p_login and not rows.stopped
	group by rows.model having bool_or(rows.automation_id = any(p_automation_ids)) on conflict do nothing;
	update public.qorpera_surface_automations set enabled = false, status = 'paused', next_run_at = null, turned_off_by = v_user,
		updated_at = clock_timestamp() where id = any(v_stopped);
	update public.qorpera_cloud_routines set status = 'paused', pause_reason = 'member', updated_at = clock_timestamp()
	where id in (select automation.routine_id from public.qorpera_surface_automations as automation where automation.id = any(v_stopped))
		and status <> 'retired';
	return public.qorpera_list_login_troubles();
end $$;

create function public.qorpera_surface_automation_off_json(p_automation public.qorpera_surface_automations)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when p_automation.enabled then '{}'::jsonb else coalesce(
		(select jsonb_build_object('off', jsonb_build_object('by', 'refusal', 'refusal', coalesce(routine.provider_refusal, 'chatgpt'),
				'times', routine.provider_refusals))
			from public.qorpera_cloud_routines as routine where routine.id = p_automation.routine_id and routine.status = 'paused'
				and routine.pause_reason = 'provider_refused'),
		case when p_automation.turned_off_by = auth.uid() then '{"off":{"by":"you"}}'::jsonb end, '{}'::jsonb) end
$$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_automation_json(public.qorpera_surface_automations)',
			') || case when p_row.claude_binding_id is null then',
			') || public.qorpera_surface_automation_off_json(p_row) || case when p_row.claude_binding_id is null then'],
		array['public.qorpera_surface_trigger_automation(uuid)',
			'v_sponsor := public.qorpera_surface_resolve_sponsor(v_auto.profile_id, v_requester);',
			'v_sponsor := public.qorpera_surface_automation_chatgpt_sponsor(v_auto);'],
		array['public.qorpera_routine_provider_refusal()',
			E'begin\n\tif new.wake_kind <> ''routine''',
			E'begin\n\tif new.status <> old.status and new.run_id is not null and new.status in (''completed'', ''failed'', ''requires_review'') then\n\t\tperform public.qorpera_note_login_outcome(new.run_id, new.status);\n\tend if;\n\tif new.wake_kind <> ''routine''']];
	v_definition text;
	v_i integer;
	v_function regprocedure;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001506000 anchor differs in %', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
	foreach v_function in array array['public.qorpera_surface_automation_turned_off()', 'public.qorpera_connection_login(uuid)',
		'public.qorpera_note_login_outcome(uuid,text)', 'public.qorpera_login_proved_at(uuid)', 'public.qorpera_login_refusal(uuid)',
		'public.qorpera_fill_login_outcomes(timestamptz)', 'public.qorpera_login_signed_in_at(uuid)',
		'public.qorpera_check_in_refusal(public.qorpera_surface_automations,uuid)', 'public.qorpera_login_refused(uuid)',
		'public.qorpera_login_accepted(uuid,uuid)', 'public.qorpera_login_json(uuid,uuid)',
		'public.qorpera_surface_automation_chatgpt_sponsor(public.qorpera_surface_automations)',
		'public.qorpera_member_working_logins(uuid,uuid)', 'public.qorpera_login_troubles(uuid)',
		'public.qorpera_surface_automation_off_json(public.qorpera_surface_automations)', 'public.qorpera_list_login_troubles()',
		'public.qorpera_continue_check_ins(uuid[],uuid,boolean)', 'public.qorpera_leave_check_ins_off(uuid[],uuid)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	grant execute on function public.qorpera_list_login_troubles(), public.qorpera_continue_check_ins(uuid[], uuid, boolean),
		public.qorpera_leave_check_ins_off(uuid[], uuid) to authenticated;
end $$;

select public.qorpera_fill_login_outcomes(statement_timestamp() - interval '1 hour');
