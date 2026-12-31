set local lock_timeout = '3s';

alter table public.qorpera_surface_automations
	add column chatgpt_connection_id uuid references public.qorpera_provider_connections(id) on delete set null,
	add column turned_off_by uuid references auth.users(id) on delete set null;

create table public.qorpera_login_troubles_left (
	user_id uuid not null references auth.users(id) on delete cascade,
	login uuid not null,
	mark text not null check (char_length(mark) between 1 and 200),
	left_at timestamptz not null default clock_timestamp(),
	primary key (user_id, login)
);
alter table public.qorpera_login_troubles_left enable row level security;
revoke all on public.qorpera_login_troubles_left from public, anon, authenticated, service_role;
comment on table public.qorpera_login_troubles_left is
	'20261001506000: the trouble of a login its owner has answered with "Leave them off" while a check-in had yet to stop: '
	'not told again until one stops.';

create function public.qorpera_surface_automation_turned_off()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.enabled then new.turned_off_by := null;
	elsif old.enabled and auth.uid() is not null then new.turned_off_by := auth.uid(); end if;
	return new;
end $$;
create trigger qorpera_surface_automation_turned_off before update of enabled on public.qorpera_surface_automations
	for each row execute function public.qorpera_surface_automation_turned_off();

create function public.qorpera_connection_login(p_connection_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_connection_claude_login(connection.id), (select (public.qorpera_capsule_model_login(
			version.credential_capsule_id)).id from public.qorpera_provider_connection_versions as version
		where version.connection_id = connection.id order by version.version desc limit 1), connection.id)
	from public.qorpera_provider_connections as connection where connection.id = p_connection_id
$$;

create function public.qorpera_login_connections(p_login uuid)
returns setof uuid language sql stable security definer set search_path = '' as $$
	select link.connection_id from public.qorpera_claude_login_links as link where link.login_id = p_login
	union select version.connection_id from public.qorpera_model_login_links as link
		join public.qorpera_provider_connection_versions as version on version.credential_capsule_id = link.credential_capsule_id
		where link.login_id = p_login
	union select version.connection_id from public.qorpera_model_logins as login
		join public.qorpera_provider_connection_versions as version on version.credential_capsule_id = login.credential_capsule_id
		where login.id = p_login
	union select connection.id from public.qorpera_provider_connections as connection where connection.id = p_login
$$;

create function public.qorpera_login_accepted(p_login uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	-- WHY: a plan that has ended still answers a reading of its use, so a reading says something only where no run was refused.
	with own as materialized (select connection_id from public.qorpera_login_connections(p_login) as connection_id), ran as (
		select max(job.finished_at) filter (where job.status = 'completed') as accepted_at,
			max(job.finished_at) filter (where job.status = 'failed' and public.qorpera_run_provider_refusal(job.run_id) is not null)
				as refused_at
		from own join public.qorpera_native_provider_connection_leases as lease on lease.provider_connection_id = own.connection_id
			and lease.created_at > statement_timestamp() - interval '7 days'
		join public.qorpera_runner_jobs as job on job.id = lease.job_id and job.status in ('completed', 'failed')
	), answered as (
		select greatest((select login.usage_read_at from public.qorpera_claude_logins as login where login.id = p_login),
			(select key.checked_at from public.qorpera_claude_keys as key where key.login_id = p_login and key.trouble is null),
			(select max((reading.provider_account_usage ->> 'observedAt')::timestamptz) from own
				join public.qorpera_native_provider_account_metadata as reading on reading.connection_id = own.connection_id)) as read_at
	)
	select coalesce(ran.accepted_at > coalesce(ran.refused_at, '-infinity')
		or (ran.refused_at is null and answered.read_at > statement_timestamp() - interval '1 day'), false) from ran cross join answered
$$;

create function public.qorpera_login_json(p_login uuid, p_connection_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(
		(select jsonb_build_object('login', login.id, 'provider', 'claude', 'kind', case login.kind when 'api_key' then 'api_key' else 'plan' end,
				'account', case login.kind when 'api_key' then (select key.key_hint from public.qorpera_claude_keys as key where key.login_id = login.id)
					else login.provider_account_email end)
			from public.qorpera_claude_logins as login where login.id = p_login),
		(select jsonb_build_object('login', p_login, 'provider', case connection.provider when 'anthropic' then 'claude' else 'chatgpt' end,
				'kind', 'plan', 'account', coalesce(
					(select login.provider_account_email from public.qorpera_model_logins as login where login.id = p_login),
					(select version.provider_account_email from public.qorpera_provider_connection_versions as version
						where version.connection_id = connection.id order by version.version desc limit 1)))
			from public.qorpera_provider_connections as connection where connection.id = p_connection_id))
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
		and public.qorpera_claude_login_used_up_until(login) is null and public.qorpera_login_accepted(login.id)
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
	where public.qorpera_login_accepted(working.login)
$$;

create function public.qorpera_login_troubles(p_user_id uuid)
returns table (automation_id uuid, profile_id uuid, company text, title text, login uuid, connection_id uuid, trouble text,
	refusal text, times integer, until timestamptz, mark text, stopped boolean)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
	v_row record;
	v_paid jsonb;
	v_waits boolean;
begin
	for v_row in select automation.id, automation.profile_id, company.name as company, automation.title, automation.enabled,
			automation.status, automation.target_surface_slug, automation.claude_binding_id, automation.next_run_at,
			automation as itself, routine.id as routine_id, routine.current_version, routine.provider_refusals, routine.provider_refusal,
			routine.provider_refused_since, routine.provider_refused_connection_id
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
		trouble := null; refusal := null; times := null; until := null; mark := null; stopped := false; connection_id := null;
		if not v_row.enabled then
			connection_id := v_row.provider_refused_connection_id;
			login := public.qorpera_connection_login(connection_id);
			continue when login is null;
			trouble := case when public.qorpera_login_accepted(login) then 'works_again' else 'refused' end;
			refusal := v_row.provider_refusal; times := v_row.provider_refusals; stopped := true;
			mark := 'refused:' || extract(epoch from v_row.provider_refused_since);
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
				from public.qorpera_claude_logins as own where own.id = login and own.status = 'needs_sign_in';
			elsif v_paid ->> 'state' = 'ended' and not (public.qorpera_claude_same_kind(v_row.claude_binding_id, p_user_id)
				and public.qorpera_member_claude_may_pay(v_row.profile_id, p_user_id)) then
				trouble := 'signed_out'; mark := 'signed_out:ended';
			elsif v_paid ->> 'state' = 'used_up' then
				trouble := 'used_up'; until := (v_paid ->> 'resetsAt')::timestamptz;
			end if;
		elsif v_row.target_surface_slug is null then
			connection_id := public.qorpera_sponsor_binding_connection((public.qorpera_surface_automation_chatgpt_sponsor(v_row.itself)
				->> 'sponsorBindingId')::uuid);
			if connection_id is null then
				select public.qorpera_sponsor_binding_connection(version.sponsor_binding_id), 'signed_out', 'signed_out:ended'
				into connection_id, trouble, mark from public.qorpera_cloud_routine_versions as version
				where version.routine_id = v_row.routine_id and version.version = v_row.current_version;
				login := public.qorpera_connection_login(connection_id);
			else
				login := public.qorpera_connection_login(connection_id);
				select 'signed_out', 'signed_out:' || own.current_version into trouble, mark
				from public.qorpera_model_logins as own where own.id = login and own.status = 'needs_sign_in';
				if trouble is null and not exists (select 1 from public.qorpera_eligible_member_accounts(v_row.profile_id, p_user_id)) then
					trouble := 'used_up'; until := public.qorpera_native_account_resets_at(connection_id);
				end if;
			end if;
		end if;
		if trouble is null and v_row.provider_refusals > 0
			and public.qorpera_connection_login(v_row.provider_refused_connection_id) = login and not public.qorpera_login_accepted(login) then
			trouble := 'refused'; refusal := v_row.provider_refusal; times := v_row.provider_refusals;
			mark := 'refused:' || extract(epoch from v_row.provider_refused_since);
		elsif trouble = 'used_up' then
			mark := 'used_up:' || coalesce(date_trunc('hour', until)::text, 'open');
			continue when not v_waits and (until is null or v_row.next_run_at is null or v_row.next_run_at >= until);
		end if;
		continue when trouble is null or login is null;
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
	return (with rows as materialized (select * from public.qorpera_login_troubles(v_user)), logins as (
		select rows.login, (array_agg(rows.connection_id order by rows.stopped desc, rows.automation_id))[1] as connection_id,
			case when bool_or(rows.trouble = 'signed_out') then 'signed_out' when bool_or(rows.trouble = 'used_up') then 'used_up'
				when bool_or(rows.trouble = 'refused') then 'refused' else 'works_again' end as trouble,
			(array_agg(rows.refusal order by rows.times desc nulls last))[1] as refusal, max(rows.times) as times, max(rows.until) as until,
			bool_or(rows.stopped) as stopped, min(rows.mark) filter (where not rows.stopped) as mark
		from rows group by rows.login
	)
	select jsonb_build_object('schema', 'qorpera.login-troubles/v1', 'logins', coalesce(jsonb_agg(
		public.qorpera_login_json(logins.login, logins.connection_id) || jsonb_build_object('trouble', logins.trouble, 'refusal', logins.refusal,
			'times', logins.times, 'until', logins.until, 'checkIns', (
				select jsonb_agg(jsonb_build_object('automationId', rows.automation_id, 'companyId', rows.profile_id, 'company', rows.company,
					'title', rows.title, 'routineId', automation.routine_id, 'stopped', rows.stopped, 'offers', case when automation.target_surface_slug is null then coalesce((
						select jsonb_agg(public.qorpera_login_json(offer.login, offer.connection_id) order by offer.kind = 'api_key', offer.login)
						from public.qorpera_member_working_logins(rows.profile_id, v_user) as offer
						where offer.login <> rows.login or rows.trouble = 'works_again'), '[]'::jsonb) else '[]'::jsonb end)
					order by rows.stopped desc, rows.company, rows.title, rows.automation_id)
				from rows join public.qorpera_surface_automations as automation on automation.id = rows.automation_id
				where rows.login = logins.login)) order by logins.stopped desc, logins.login), '[]'::jsonb))
	from logins where logins.stopped or not exists (select 1 from public.qorpera_login_troubles_left as answered
		where answered.user_id = v_user and answered.login = logins.login and answered.mark = logins.mark));
end $$;

create function public.qorpera_continue_check_ins(p_automation_ids uuid[], p_login uuid, p_paid_by_the_use boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid := auth.uid();
	v_auto public.qorpera_surface_automations%rowtype;
	v_trouble record;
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
	for v_auto in select automation.* from public.qorpera_surface_automations as automation
		where automation.id = any(p_automation_ids) and automation.owner_user_id = v_user and automation.target_surface_slug is null
		order by automation.id for update
	loop
		select * into v_trouble from public.qorpera_login_troubles(v_user) as rows where rows.automation_id = v_auto.id;
		continue when not found;
		perform public.qorpera_assert_surface_member(v_auto.profile_id, true);
		select * into v_offer from public.qorpera_member_working_logins(v_auto.profile_id, v_user) as offer where offer.login = p_login;
		continue when not found;
		v_binding := null;
		if v_offer.connection_id is null then
			perform public.qorpera_link_member_claude_login(v_auto.profile_id, v_user, p_login);
			select binding.id into v_binding from public.qorpera_claude_login_links as link
			join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
			join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
				and binding.profile_id = v_auto.profile_id and binding.created_by_user_id = v_user and binding.status = 'active'
			where link.profile_id = v_auto.profile_id and link.login_id = p_login and link.owner_user_id = v_user
			order by sponsor.created_at, binding.id limit 1;
			continue when public.qorpera_claude_binding_state(v_auto.profile_id, v_binding) ->> 'state' is distinct from 'ok';
		end if;
		update public.qorpera_surface_automations set enabled = true, status = 'idle', claude_binding_id = v_binding,
			chatgpt_connection_id = v_offer.connection_id,
			claude_model = case when v_binding is not null then claude_model end,
			claude_effort = case when v_binding is not null then claude_effort end,
			next_run_at = case when v_trouble.stopped then clock_timestamp() else next_run_at end, updated_at = clock_timestamp()
		where id = v_auto.id;
		if v_auto.routine_id is not null then
			update public.qorpera_cloud_routines set status = 'active', pause_reason = null, provider_refusals = 0, provider_refused_since = null,
				provider_refused_connection_id = null, provider_refusal = null, updated_at = clock_timestamp()
			where id = v_auto.routine_id and status <> 'retired';
			perform public.qorpera_end_left_routine_runs(v_auto.routine_id,
				coalesce(v_offer.connection_id, public.qorpera_sponsor_binding_connection(v_binding)));
		end if;
		v_done := v_done || v_auto.id;
	end loop;
	return public.qorpera_list_login_troubles() || jsonb_build_object('continued', to_jsonb(v_done));
end $$;

create function public.qorpera_leave_check_ins_off(p_automation_ids uuid[], p_login uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid := auth.uid();
	v_auto public.qorpera_surface_automations%rowtype;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null then
		raise exception 'Sign in to leave a check-in off' using errcode = '42501'; end if;
	if p_login is null or p_automation_ids is null or cardinality(p_automation_ids) > 100 then
		raise exception 'A login and its check-ins are required' using errcode = '22023'; end if;
	insert into public.qorpera_login_troubles_left(user_id, login, mark)
	select v_user, p_login, min(rows.mark) from public.qorpera_login_troubles(v_user) as rows
	where rows.login = p_login and not rows.stopped having min(rows.mark) is not null
	on conflict (user_id, login) do update set mark = excluded.mark, left_at = clock_timestamp();
	for v_auto in select automation.* from public.qorpera_surface_automations as automation
		where automation.id = any(p_automation_ids) and automation.owner_user_id = v_user order by automation.id for update
	loop
		continue when not exists (select 1 from public.qorpera_login_troubles(v_user) as rows
			where rows.automation_id = v_auto.id and rows.login = p_login and rows.stopped);
		update public.qorpera_surface_automations set enabled = false, status = 'paused', next_run_at = null, turned_off_by = v_user,
			updated_at = clock_timestamp() where id = v_auto.id;
		update public.qorpera_cloud_routines set status = 'paused', pause_reason = 'member', updated_at = clock_timestamp()
		where id = v_auto.routine_id and status <> 'retired';
	end loop;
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
			'v_sponsor := public.qorpera_surface_automation_chatgpt_sponsor(v_auto);']];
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
		'public.qorpera_login_connections(uuid)', 'public.qorpera_login_accepted(uuid)', 'public.qorpera_login_json(uuid,uuid)',
		'public.qorpera_surface_automation_chatgpt_sponsor(public.qorpera_surface_automations)',
		'public.qorpera_member_working_logins(uuid,uuid)', 'public.qorpera_login_troubles(uuid)',
		'public.qorpera_surface_automation_off_json(public.qorpera_surface_automations)', 'public.qorpera_list_login_troubles()',
		'public.qorpera_continue_check_ins(uuid[],uuid,boolean)', 'public.qorpera_leave_check_ins_off(uuid[],uuid)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	grant execute on function public.qorpera_list_login_troubles(), public.qorpera_continue_check_ins(uuid[], uuid, boolean),
		public.qorpera_leave_check_ins_off(uuid[], uuid) to authenticated;
end $$;
