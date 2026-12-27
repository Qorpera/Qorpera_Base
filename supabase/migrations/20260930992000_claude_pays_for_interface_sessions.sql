set local lock_timeout = '3s';

alter table public.qorpera_surface_sessions add column claude_binding_id uuid, add column claude_model text,
	add column claude_effort text;
alter table public.qorpera_missions add column claude_binding_id uuid, add column claude_model text,
	add column claude_effort text;
alter table public.qorpera_surface_automations add column claude_binding_id uuid, add column claude_model text,
	add column claude_effort text,
	add constraint qorpera_surface_automations_claude_target check (claude_binding_id is null or target_surface_slug is not null);
create index qorpera_surface_sessions_claude_turns on public.qorpera_surface_sessions(worker_id)
	where claude_binding_id is not null and state in ('running', 'reconciling_running');
create index qorpera_surface_sessions_claude_automation on public.qorpera_surface_sessions((origin_ref ->> 'automationId'))
	where claude_binding_id is not null and state in ('queued', 'running', 'reconciling', 'reconciling_running');
alter table public.qorpera_coding_sessions add column waits_checked_at timestamptz;

create function pg_temp.cis_replace(p_target regprocedure, p_old text, p_new text, p_times integer default 1)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> p_times then
		raise exception '20260930992000 anchor found % time(s) in %: %', v_found, p_target, left(p_old, 120); end if;
	execute replace(v_definition, p_old, p_new);
end $$;
create function pg_temp.cis_arguments(p_target regprocedure, p_last text, p_added text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_name name; v_new regprocedure; v_grants text[];
begin
	if (length(v_definition) - length(replace(v_definition, p_last || ')', ''))) / length(p_last || ')') <> 1 then
		raise exception '20260930992000 arguments differ in %', p_target; end if;
	select fn.proname, array(select distinct pg_get_userbyid(acl.grantee) from aclexplode(fn.proacl) as acl
		where acl.grantee not in (0, fn.proowner) and acl.privilege_type = 'EXECUTE') into v_name, v_grants
	from pg_proc as fn where fn.oid = p_target;
	execute format('drop function %s', p_target);
	execute replace(v_definition, p_last || ')', p_last || ', ' || p_added || ')');
	select fn.oid::regprocedure into strict v_new from pg_proc as fn
	where fn.pronamespace = 'public'::regnamespace and fn.proname = v_name;
	execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_new);
	if cardinality(v_grants) > 0 then
		execute format('grant execute on function %s to %s', v_new,
			(select string_agg(quote_ident(role), ', ') from unnest(v_grants) as role));
	end if;
end $$;

do $$
begin
	-- WHY: production's 20260930873000 holds a turn whose login is at its limit; one on a Claude login waits as a coding turn.
	if to_regprocedure('public.qorpera_surface_usage_wait(uuid,bigint)') is not null then
		perform pg_temp.cis_replace('public.qorpera_surface_usage_wait(uuid,bigint)'::regprocedure,
			'		and public.qorpera_native_account_remaining(', '		and public.qorpera_binding_claude_login(p_binding_id) is null
		and public.qorpera_native_account_remaining(');
	end if;
end $$;

create function public.qorpera_claude_binding_owner(p_binding_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select link.owner_user_id from public.qorpera_claude_login_links as link
	where link.connection_id = public.qorpera_sponsor_binding_connection(p_binding_id)
$$;

create function public.qorpera_claude_binding_state(p_profile_id uuid, p_binding_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_paid record; v_state text; v_resets timestamptz;
begin
	select sponsor.version, link.owner_user_id, link.login_id, connection.id as connection_id, login.status,
		binding.profile_id = p_profile_id and link.profile_id = p_profile_id and binding.status = 'active'
			and connection.status = 'active' and sponsor.allow_autonomous
			and login.owner_user_id = link.owner_user_id and login.status in ('active', 'needs_sign_in')
			and login.principal_id = public.qorpera_company_account_vault(p_profile_id)
			and public.qorpera_claude_sign_in_open(p_profile_id, link.owner_user_id)
			and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
				and member.user_id = link.owner_user_id and member.role in ('owner', 'admin', 'contributor')) as stands
	into v_paid
	from public.qorpera_execution_sponsor_versions as sponsor
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
	join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
	join public.qorpera_claude_login_links as link on link.connection_id = connection.id
	join public.qorpera_claude_logins as login on login.id = link.login_id
	where sponsor.binding_id = p_binding_id
	order by sponsor.version desc limit 1;
	v_state := case
		when not public.qorpera_active_bundle_claude_engine() then 'off'
		when v_paid.stands is not true then 'ended'
		when v_paid.status = 'needs_sign_in' then 'sign_in'
		when public.qorpera_sponsor_waits_for_usage_limit(p_binding_id, v_paid.version) then
			case when public.qorpera_connection_login_pass_refused(v_paid.connection_id, (select sponsor.provider_connection_version
				from public.qorpera_execution_sponsor_versions as sponsor where sponsor.binding_id = p_binding_id
					and sponsor.version = v_paid.version)) then 'sign_in' else 'used_up' end
		else 'ok' end;
	if v_state = 'used_up' then v_resets := public.qorpera_native_account_resets_at(v_paid.connection_id); end if;
	return jsonb_build_object('state', v_state, 'owner', v_paid.owner_user_id, 'binding', p_binding_id,
		'version', v_paid.version, 'login', v_paid.login_id, 'resetsAt', v_resets);
end $$;

create function public.qorpera_claude_binding_json(p_profile_id uuid, p_binding_id uuid, p_worker_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_paid jsonb := public.qorpera_claude_binding_state(p_profile_id, p_binding_id); v_state text := v_paid ->> 'state';
begin
	if v_state = 'ok' and exists (select 1 from public.qorpera_coding_sessions as coding
		join public.qorpera_runtime_workers as worker on worker.id = coding.worker_id
		where coding.worker_id = p_worker_id and coding.phase in ('queued', 'input_ready') and worker.state = 'active'
			and public.qorpera_claude_worker_waits(worker)) then
		v_state := 'slots';
	end if;
	return jsonb_build_object('own', coalesce((v_paid ->> 'owner')::uuid = auth.uid(), false), 'state', v_state,
		'resetsAt', v_paid -> 'resetsAt', 'ownerName', (select member.display_name from public.qorpera_profile_members as member
			where member.profile_id = p_profile_id and member.user_id = (v_paid ->> 'owner')::uuid));
end $$;

create function public.qorpera_claude_owner_words(p_profile_id uuid, p_binding_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select coalesce((select nullif(btrim(member.display_name), '') from public.qorpera_profile_members as member
		where member.profile_id = p_profile_id and member.user_id = public.qorpera_claude_binding_owner(p_binding_id)),
		'another member') || '''s Claude login'
$$;

create function public.qorpera_claude_binding_for_owner(p_profile_id uuid, p_owner_user_id uuid, p_binding_id uuid)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare v_binding uuid;
begin
	if public.qorpera_claude_binding_owner(p_binding_id) is distinct from p_owner_user_id or p_owner_user_id is null then
		raise exception 'Work on a Claude login stays with its owner' using errcode = '42501';
	end if;
	if public.qorpera_claude_binding_state(p_profile_id, p_binding_id) ->> 'state' in ('ok', 'used_up', 'sign_in') then
		return p_binding_id;
	end if;
	v_binding := (public.qorpera_member_claude_selection(p_profile_id, p_owner_user_id) ->> 'sponsorBindingId')::uuid;
	if v_binding is null then perform public.qorpera_refuse_claude_unavailable(); end if;
	return v_binding;
end $$;

create function public.qorpera_member_interface_payer(p_profile_id uuid, p_user_id uuid)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare v_binding uuid;
begin
	if not public.qorpera_active_bundle_claude_engine() then return null; end if;
	if public.qorpera_member_coding_default(p_profile_id, p_user_id) ->> 'harness' <> 'claude-code'
		and (exists (select 1 from public.qorpera_member_default_models as chosen
				where chosen.user_id = p_user_id and chosen.coding_model is not null)
			or not public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
			or not exists (select 1 from public.qorpera_claude_logins as login
				where login.owner_user_id = p_user_id and login.in_use and login.status = 'needs_sign_in')) then
		return null;
	end if;
	v_binding := (public.qorpera_member_claude_selection(p_profile_id, p_user_id) ->> 'sponsorBindingId')::uuid;
	if v_binding is null then perform public.qorpera_refuse_claude_unavailable(); end if;
	return v_binding;
end $$;

create function public.qorpera_interface_run_payer(p_profile_id uuid, p_run_id uuid, p_starts_work boolean default true)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_run public.qorpera_execution_runs%rowtype;
begin
	if p_run_id is null and not public.qorpera_active_bundle_claude_engine() then return null; end if;
	select run.* into v_run from public.qorpera_execution_runs as run
	where run.id = p_run_id and run.profile_id = p_profile_id;
	if not found then
		raise exception 'Interface work needs the run that asks for it' using errcode = '42501';
	end if;
	if public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null then return null; end if;
	if public.qorpera_claude_binding_owner(v_run.sponsor_binding_id) is distinct from v_run.requested_by_user_id then
		raise exception 'A Claude login pays only for its owner''s work' using errcode = '42501';
	end if;
	if p_starts_work and not public.qorpera_active_bundle_claude_engine() then
		raise exception 'Interface work from a conversation on Claude is not open right now' using errcode = '55000';
	end if;
	return jsonb_build_object('binding', v_run.sponsor_binding_id, 'owner', v_run.requested_by_user_id,
		'model', v_run.model_id, 'effort', v_run.claude_effort);
end $$;

create function public.qorpera_interface_mission_payer_matches(p_profile_id uuid, p_mission_id uuid, p_payer jsonb)
returns void language plpgsql stable security definer set search_path = '' as $$
declare v_binding uuid;
begin
	if p_mission_id is null then return; end if;
	select mission.claude_binding_id into v_binding from public.qorpera_missions as mission
	where mission.id = p_mission_id and mission.profile_id = p_profile_id;
	if not found then return; end if;
	if (v_binding is null) <> (p_payer is null)
		or public.qorpera_claude_binding_owner(v_binding) is distinct from (p_payer ->> 'owner')::uuid then
		raise exception 'This mission is not paid by the account this conversation runs on. Start a new mission.'
			using errcode = '55000';
	end if;
end $$;

create function public.qorpera_interface_mission_takes_payer(p_profile_id uuid, p_mission_id uuid, p_payer jsonb)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_missions set claude_binding_id = (p_payer ->> 'binding')::uuid, claude_model = p_payer ->> 'model',
		claude_effort = p_payer ->> 'effort'
	where id = p_mission_id and profile_id = p_profile_id and p_payer is not null and claude_binding_id is not null
		and claude_binding_id <> (p_payer ->> 'binding')::uuid and status not in ('completed', 'shipping', 'cancelled')
$$;

create function public.qorpera_surface_steer_payer(p_profile_id uuid, p_session_id uuid, p_run_id uuid)
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id); v_binding uuid;
begin
	select session.claude_binding_id into v_binding from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id;
	if not found then return null; end if;
	if v_binding is null and v_payer is null then return null; end if;
	if v_binding is null then
		raise exception 'This session is not paid by the Claude login this conversation runs on. Reply in the Interface, or start a new session.'
			using errcode = '55000';
	elsif v_payer is null then
		raise exception 'This session runs on a Claude login and this conversation does not. Reply in the Interface, or start a new session.'
			using errcode = '55000';
	elsif public.qorpera_claude_binding_owner(v_binding) is distinct from (v_payer ->> 'owner')::uuid then
		raise exception 'This session runs on %. Start your own session to go on.',
			public.qorpera_claude_owner_words(p_profile_id, v_binding) using errcode = '55000';
	end if;
	return (v_payer ->> 'binding')::uuid;
end $$;

create function public.qorpera_surface_session_claude_payer_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if tg_op = 'INSERT' then
		if new.claude_binding_id is null then
			if new.parent_run_id is not null and exists (select 1 from public.qorpera_execution_runs as run
				where run.id = new.parent_run_id and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
				raise exception 'A session asked for on a Claude login is paid by it' using errcode = '42501';
			end if;
			return new;
		end if;
		if new.created_by_user_id is distinct from public.qorpera_claude_binding_owner(new.claude_binding_id)
				and new.created_by_user_id is not null
			or new.parent_run_id is not null and not exists (select 1 from public.qorpera_execution_runs as run
				where run.id = new.parent_run_id and public.qorpera_claude_binding_owner(run.sponsor_binding_id)
					= public.qorpera_claude_binding_owner(new.claude_binding_id)) then
			raise exception 'A Claude login pays only for its owner''s work' using errcode = '42501';
		end if;
	elsif new.claude_binding_id is not distinct from old.claude_binding_id then
		return new;
	elsif new.claude_binding_id is null or old.claude_binding_id is null
		or public.qorpera_claude_binding_owner(new.claude_binding_id)
			is distinct from public.qorpera_claude_binding_owner(old.claude_binding_id) then
		raise exception 'Work on a Claude login stays with its owner' using errcode = '42501';
	end if;
	if public.qorpera_claude_binding_owner(new.claude_binding_id) is null or not exists (
		select 1 from public.qorpera_execution_sponsor_bindings as binding
		where binding.id = new.claude_binding_id and binding.profile_id = new.profile_id) then
		raise exception 'Only a Claude login of this company pays here' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_surface_sessions_claude_payer before insert or update of claude_binding_id
	on public.qorpera_surface_sessions for each row execute function public.qorpera_surface_session_claude_payer_guard();

create function public.qorpera_mission_claude_payer_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if tg_op = 'UPDATE' and new.claude_binding_id is not distinct from old.claude_binding_id then return new; end if;
	if tg_op = 'UPDATE' and (new.claude_binding_id is null or old.claude_binding_id is null
		or public.qorpera_claude_binding_owner(new.claude_binding_id)
			is distinct from public.qorpera_claude_binding_owner(old.claude_binding_id)) then
		raise exception 'Work on a Claude login stays with its owner' using errcode = '42501';
	end if;
	if new.claude_binding_id is not null and (public.qorpera_claude_binding_owner(new.claude_binding_id) is null or not exists (
		select 1 from public.qorpera_execution_sponsor_bindings as binding
		where binding.id = new.claude_binding_id and binding.profile_id = new.profile_id)) then
		raise exception 'Only a Claude login of this company pays here' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_missions_claude_payer before insert or update of claude_binding_id
	on public.qorpera_missions for each row execute function public.qorpera_mission_claude_payer_guard();

create function public.qorpera_surface_automation_claude_payer_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.claude_binding_id is null or new.owner_user_id is null then
		new.claude_binding_id := null;
		new.claude_model := null;
		new.claude_effort := null;
		return new;
	end if;
	if public.qorpera_claude_binding_owner(new.claude_binding_id) is distinct from new.owner_user_id or not exists (
		select 1 from public.qorpera_execution_sponsor_bindings as binding
		where binding.id = new.claude_binding_id and binding.profile_id = new.profile_id) then
		raise exception 'A Claude login pays only for its owner''s automations' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_surface_automations_claude_payer before insert or update of claude_binding_id, owner_user_id
	on public.qorpera_surface_automations for each row execute function public.qorpera_surface_automation_claude_payer_guard();

create function public.qorpera_surface_claude_coding(p_session public.qorpera_surface_sessions, p_paid jsonb,
	p_worker public.qorpera_runtime_workers)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_chosen public.qorpera_member_default_models%rowtype; v_model text; v_effort text;
begin
	if not public.qorpera_coding_claude_driver_ready() then return jsonb_build_object('status', 'no_coding_executor'); end if;
	select * into v_chosen from public.qorpera_member_default_models where user_id = (p_paid ->> 'owner')::uuid;
	if v_chosen.coding_model in ('claude-fable-5-2', 'claude-opus-5-5') then
		v_model := v_chosen.coding_model;
		v_effort := coalesce(v_chosen.coding_effort, 'high');
	else
		v_model := coalesce(p_worker.claude_model, p_session.claude_model, 'claude-opus-5-5');
		v_effort := coalesce(p_worker.claude_effort, p_session.claude_effort,
			case when v_chosen.coding_model is null then v_chosen.coding_effort end, 'high');
	end if;
	return jsonb_build_object('status', 'ok', 'harness', 'claude-code', 'bindingId', p_paid -> 'binding',
		'version', p_paid -> 'version', 'model', v_model, 'claudeLoginId', p_paid -> 'login', 'claudeModel', v_model,
		'claudeEffort', v_effort);
end $$;

create function public.qorpera_surface_claude_unavailable(p_session_id uuid, p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_surface_sessions set retry_count = greatest(retry_count, 1), updated_at = clock_timestamp()
	where id = p_session_id and lease_token = p_lease_token and state in ('running', 'reconciling_running');
	return jsonb_build_object('status', 'unavailable', 'reason', 'claude_unavailable');
end $$;

select pg_temp.cis_replace('public.qorpera_surface_enqueue_session_run(uuid,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_conflict_paths text[];
$old$, $new$	v_conflict_paths text[];
	v_claude jsonb;
$new$),
	($old$	v_member_initiated := public.qorpera_surface_turn_member_initiated(v_peek);
	if v_member_initiated then$old$,
	$new$	v_member_initiated := public.qorpera_surface_turn_member_initiated(v_peek);
	if v_peek.claude_binding_id is not null then
		v_claude := public.qorpera_claude_binding_state(v_peek.profile_id, v_peek.claude_binding_id);
		if v_claude ->> 'state' in ('ended', 'off') then
			return public.qorpera_surface_claude_unavailable(p_session_id, p_lease_token);
		end if;
		v_requester := (v_claude ->> 'owner')::uuid;
	elsif v_member_initiated then$new$),
	($old$	if v_session.id is null or v_session.state not in ('running', 'reconciling_running')
		or v_session.lease_token is distinct from p_lease_token then$old$,
	$new$	if v_session.id is null or v_session.state not in ('running', 'reconciling_running')
		or v_session.claude_binding_id is distinct from v_peek.claude_binding_id
		or v_session.lease_token is distinct from p_lease_token then$new$),
	($old$		v_coding_sponsor := public.qorpera_surface_resolve_coding_sponsor(
			v_session.profile_id,
			v_cofounder.environment_id,
			v_requester,
			v_member_initiated,
			v_coding_session.harness,
			v_worker.id is not null
		);
$old$, $new$		if v_claude is null then
			v_coding_sponsor := public.qorpera_surface_resolve_coding_sponsor(
				v_session.profile_id,
				v_cofounder.environment_id,
				v_requester,
				v_member_initiated,
				v_coding_session.harness,
				v_worker.id is not null
			);
		elsif v_coding_session.worker_id is not null and v_coding_session.harness <> 'claude-code' then
			return public.qorpera_surface_claude_unavailable(v_session.id, p_lease_token);
		else
			v_coding_sponsor := public.qorpera_surface_claude_coding(v_session, v_claude, v_worker);
		end if;
$new$),
	($old$	if v_session.wake_id is not null then
		select * into v_existing_wake$old$,
	$new$	if v_claude is not null then
		return public.qorpera_surface_claude_unavailable(v_session.id, p_lease_token);
	end if;
	if v_session.wake_id is not null then
		select * into v_existing_wake$new$)) as sides(old, new);

select pg_temp.cis_replace('public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure,
	$old$'sponsor', public.qorpera_surface_resolve_sponsor(c.profile_id, case when c.turn_member_initiated is false then null::uuid else coalesce(c.turn_requested_by_user_id, c.created_by_user_id) end),$old$,
	$new$'sponsor', case when c.claude_binding_id is null then public.qorpera_surface_resolve_sponsor(c.profile_id, case when c.turn_member_initiated is false then null::uuid else coalesce(c.turn_requested_by_user_id, c.created_by_user_id) end) end,$new$);

create function public.qorpera_claude_turn_refused_until(p_worker public.qorpera_runtime_workers)
returns timestamptz language plpgsql volatile security definer set search_path = '' as $$
declare v_waits integer;
begin
	if coalesce(p_worker.result ->> 'reason', '') !~ '(^|:)CODING_CLAUDE_SIGNED_OUT$' then return null; end if;
	select count(*)::integer into v_waits from public.qorpera_coding_session_turns as turn
	where turn.worker_id = p_worker.id and turn.sequence < p_worker.sequence
		and turn.settled_at > clock_timestamp() - interval '2 hours'
		and turn.sequence > coalesce((select max(other.sequence) from public.qorpera_coding_session_turns as other
			where other.worker_id = p_worker.id and other.sequence < p_worker.sequence
				and coalesce(other.outcome ->> 'reason', '') !~ '(^|:)CODING_CLAUDE_SIGNED_OUT$'), 0);
	if v_waits >= coalesce((select settings.rate_limit_waits from public.qorpera_member_rate_limit_settings as settings), 0) then
		return null;
	end if;
	return clock_timestamp() + (array[1, 2, 4, 8, 15])[least(v_waits + 1, 5)] * interval '1 minute' * (0.8 + 0.4 * random());
end $$;

create function public.qorpera_surface_claude_turns_wait(p_now timestamptz, p_cap integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_waiting uuid[]; v_sessions uuid[];
begin
	select array_agg(kept.worker_id), array_agg(kept.surface_session_id) into v_waiting, v_sessions
	from (select waiting.worker_id, session.id as surface_session_id from public.qorpera_surface_sessions as session
		join public.qorpera_coding_sessions as waiting on waiting.worker_id = session.worker_id
			and waiting.phase in ('queued', 'input_ready')
			and greatest(waiting.updated_at, waiting.waits_checked_at) <= p_now - interval '20 minutes'
		join public.qorpera_runtime_workers as worker on worker.id = session.worker_id and worker.state = 'active'
			and worker.owner_sponsor_binding_id = session.claude_binding_id
		where session.claude_binding_id is not null and session.state in ('running', 'reconciling_running')
			and case public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
				when 'ok' then public.qorpera_claude_worker_waits(worker)
				else public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state'
					in ('used_up', 'sign_in') end
		order by waiting.worker_id limit greatest(1, coalesce(p_cap, 1)) for update of waiting skip locked) as kept;
	if v_waiting is null then
		update public.qorpera_surface_reconciliations set expires_at = p_now + interval '24 hours'
		where id in (select repair.id from public.qorpera_surface_sessions as session
			join public.qorpera_surface_reconciliations as repair on repair.session_id = session.id
				and repair.status in ('queued', 'running') and repair.expires_at <= p_now + interval '20 hours'
			join public.qorpera_coding_sessions as working on working.worker_id = session.worker_id
				and working.phase in ('preparing', 'running', 'publishing') and working.lease_until > p_now
			where session.claude_binding_id is not null and session.state = 'reconciling_running'
			order by repair.id limit greatest(1, coalesce(p_cap, 1)) for update of repair skip locked);
		return found;
	end if;
	update public.qorpera_coding_sessions set waits_checked_at = p_now where worker_id = any(v_waiting);
	update public.qorpera_surface_reconciliations set expires_at = greatest(expires_at, p_now + interval '24 hours')
	where id in (select repair.id from public.qorpera_surface_reconciliations as repair
		where repair.session_id = any(v_sessions) and repair.status in ('queued', 'running')
		order by repair.id for update skip locked);
	return true;
end $$;
select pg_temp.cis_replace('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	'coalesce(cs.updated_at, cs.created_at)', 'greatest(cs.updated_at, cs.created_at, cs.waits_checked_at)', 2);
select pg_temp.cis_replace('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	'coalesce(v_cs.updated_at, v_cs.created_at)', 'greatest(v_cs.updated_at, v_cs.created_at, v_cs.waits_checked_at)');
select pg_temp.cis_replace('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	$old$begin
	select s.profile_id into v_dead_profile_id
$old$, $new$begin
	-- WHY: it holds coding-session and repair rows, and the rest of this pass waits for workers, which every other path
	-- locks before those. So the pass ends here; the next one, seconds later, does the rest.
	if public.qorpera_surface_claude_turns_wait(p_now, p_cap) then return; end if;
	select s.profile_id into v_dead_profile_id
$new$);

select pg_temp.cis_replace('public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)'::regprocedure,
	'					and r.expires_at > clock_timestamp()',
	'					and (r.expires_at > clock_timestamp() or v_session.claude_binding_id is not null)');

select pg_temp.cis_replace('public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_sync_head_sha text;
begin$old$, $new$	v_sync_head_sha text;
	v_spent integer;
	v_state text;
	v_refused_until timestamptz;
begin$new$),
	($old$			where id = v_surf_session.id;
		end if;
		perform public.qorpera_surface_complete_session_turn(
			v_surf_session.id,
			'failed',
			p_summary,
			null,
			null,
			null,
			v_surf_session.lease_token
		);
$old$, $new$			where id = v_surf_session.id;
		end if;
		if v_surf_session.claude_binding_id is not null then
			v_state := public.qorpera_claude_binding_state(v_surf_session.profile_id, v_surf_session.claude_binding_id) ->> 'state';
			if v_state in ('ok', 'used_up', 'sign_in') then
				v_refused_until := public.qorpera_claude_turn_refused_until(p_worker);
			end if;
		end if;
		if v_refused_until is not null or (p_worker.result ->> 'reason' in ('usage_limit', 'login_needs_sign_in')
			and v_state in ('used_up', 'sign_in')) then
			v_spent := v_surf_session.retry_count;
			update public.qorpera_surface_sessions set retry_count = 0 where id = v_surf_session.id;
		end if;
		perform public.qorpera_surface_complete_session_turn(
			v_surf_session.id,
			'failed',
			case when v_spent is null then p_summary
				when p_worker.result ->> 'reason' = 'usage_limit' then 'The Claude plan that pays for this session reached its limit. '
					|| 'The work goes on by itself when the limit resets.'
				when v_refused_until is not null then 'Claude did not accept the login that pays for this session. '
					|| 'The work tries again by itself in a few minutes.'
				else 'The Claude login that pays for this session needs a new sign-in. The work goes on by itself after that.' end,
			null,
			null,
			null,
			v_surf_session.lease_token
		);
		if v_spent is not null then
			update public.qorpera_surface_sessions set retry_count = v_spent, lease_expires_at = v_refused_until
			where id = v_surf_session.id and state in ('queued', 'reconciling') and retry_count = 1;
		end if;
$new$)) as sides(old, new);

select pg_temp.cis_replace('public.qorpera_pin_wake_occurrence()'::regprocedure, sides.old, sides.new)
from (values ($old$	v_surf_esc public.qorpera_surface_escalations%rowtype;$old$,
		$new$	v_surf_claude jsonb;
	v_surf_esc public.qorpera_surface_escalations%rowtype;$new$),
	($old$			raise exception 'Wake surface session is unavailable' using errcode = '42501'; end if;
$old$, $new$			raise exception 'Wake surface session is unavailable' using errcode = '42501'; end if;
		if v_surf_session.claude_binding_id is not null then
			raise exception 'A session on a Claude login runs as a coding turn' using errcode = '42501'; end if;
$new$),
	($old$		v_surf_member_initiated := public.qorpera_surface_turn_member_initiated(v_surf_session);
		new.requested_by_user_id := coalesce(
$old$, $new$		v_surf_member_initiated := public.qorpera_surface_turn_member_initiated(v_surf_session);
		if v_surf_session.claude_binding_id is not null then
			v_surf_claude := public.qorpera_claude_binding_state(new.profile_id, v_surf_session.claude_binding_id);
			if v_surf_claude ->> 'state' in ('ended', 'off') then
				raise exception 'The Claude login that pays for this session cannot pay right now' using errcode = '42501'; end if;
		end if;
		new.requested_by_user_id := coalesce(
			(v_surf_claude ->> 'owner')::uuid,
$new$),
	($old$		v_surf_sponsor := public.qorpera_surface_resolve_sponsor(new.profile_id, new.requested_by_user_id);
		if v_surf_sponsor is null
			or nullif(v_surf_sponsor ->> 'sponsorBindingId', '') is null
			or nullif(v_surf_sponsor ->> 'sponsorVersion', '') is null then
			raise exception 'No model account can pay for this work' using errcode = '42501'; end if;
		new.sponsor_binding_id := (v_surf_sponsor ->> 'sponsorBindingId')::uuid;
		new.sponsor_version := (v_surf_sponsor ->> 'sponsorVersion')::integer;
		new.logical_computer_id := null;
		new.session_id := public.qorpera_folder_wake_public_session($old$,
	$new$		if v_surf_claude is null then
			v_surf_sponsor := public.qorpera_surface_resolve_sponsor(new.profile_id, new.requested_by_user_id);
		else
			v_surf_sponsor := jsonb_build_object('sponsorBindingId', v_surf_claude -> 'binding',
				'sponsorVersion', v_surf_claude -> 'version');
		end if;
		if v_surf_sponsor is null
			or nullif(v_surf_sponsor ->> 'sponsorBindingId', '') is null
			or nullif(v_surf_sponsor ->> 'sponsorVersion', '') is null then
			raise exception 'No model account can pay for this work' using errcode = '42501'; end if;
		new.sponsor_binding_id := (v_surf_sponsor ->> 'sponsorBindingId')::uuid;
		new.sponsor_version := (v_surf_sponsor ->> 'sponsorVersion')::integer;
		new.logical_computer_id := null;
		new.session_id := public.qorpera_folder_wake_public_session($new$),
	($old$		new.requested_by_user_id := v_surf_worker.owner_user_id;
$old$, $new$		if (v_surf_session.claude_binding_id is not null
				or public.qorpera_binding_claude_login(v_surf_worker.owner_sponsor_binding_id) is not null)
			and (v_surf_session.claude_binding_id is distinct from v_surf_worker.owner_sponsor_binding_id
				or public.qorpera_claude_binding_owner(v_surf_session.claude_binding_id) is distinct from v_surf_worker.owner_user_id) then
			raise exception 'A session on a Claude login is paid by that login' using errcode = '42501'; end if;
		new.requested_by_user_id := v_surf_worker.owner_user_id;
$new$)) as sides(old, new);

create or replace function public.qorpera_claude_run_admitted(p_run public.qorpera_execution_runs, p_connection_id uuid)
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
				or exists (select 1 from public.qorpera_wake_occurrences as wake
					join public.qorpera_runtime_workers as worker on worker.id = wake.source_id and worker.species = 'coding'
						and worker.harness = 'claude-code' and worker.profile_id = p_run.profile_id
						and worker.owner_sponsor_binding_id = p_run.sponsor_binding_id
					join public.qorpera_surface_sessions as session on session.id = worker.surface_session_id
						and session.profile_id = p_run.profile_id and session.claude_binding_id = p_run.sponsor_binding_id
					where wake.id = p_run.source_id and wake.wake_kind = 'agent' and wake.source_kind = 'worker-dispatch'
						and wake.parent_run_id is null and wake.sponsor_binding_id = p_run.sponsor_binding_id)
				or exists (select 1 from public.qorpera_wake_occurrences as wake
					join public.qorpera_surface_escalations as escalation on escalation.id = wake.source_id
						and escalation.profile_id = p_run.profile_id
					join public.qorpera_surface_sessions as session on session.id = escalation.session_id
						and session.profile_id = p_run.profile_id and session.claude_binding_id = p_run.sponsor_binding_id
					where wake.id = p_run.source_id and wake.wake_kind = 'agent' and wake.source_kind = 'surface-escalation'
						and wake.parent_run_id is null and wake.sponsor_binding_id = p_run.sponsor_binding_id)
			else false end
$$;

select pg_temp.cis_replace('public.qorpera_claude_run_choice(public.qorpera_execution_runs)'::regprocedure,
	$old$			and worker.claude_model in ('claude-fable-5-2', 'claude-opus-5-5')
		where wake.id = p_run.source_id;
$old$, $new$			and worker.claude_model in ('claude-fable-5-2', 'claude-opus-5-5')
		where wake.id = p_run.source_id;
		if not found then
			select coalesce(worker.claude_model, session.claude_model), coalesce(worker.claude_effort, session.claude_effort)
			into v_model, v_effort
			from public.qorpera_wake_occurrences as wake
			left join public.qorpera_surface_escalations as escalation on wake.source_kind = 'surface-escalation'
				and escalation.id = wake.source_id
			left join public.qorpera_surface_sessions as session on session.id = escalation.session_id
			left join public.qorpera_runtime_workers as worker on worker.id = case wake.source_kind
				when 'worker-dispatch' then wake.source_id when 'surface-escalation' then session.worker_id end
			where wake.id = p_run.source_id and wake.parent_run_id is null;
		end if;
$new$);

select pg_temp.cis_replace('public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)'::regprocedure,
	$old$(%)', v_esc.id, sqlerrm, sqlstate;
$old$, $new$(%)', v_esc.id, sqlerrm, sqlstate;
		if v_session.claude_binding_id is not null and p_reason <> 'verification_requested'
			and public.qorpera_claude_binding_state(v_session.profile_id, v_session.claude_binding_id) ->> 'state' in ('ended', 'off') then
			insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
			values (v_session.profile_id, v_session.id, 'system', left('The agent was not told about this, because the Claude login '
				|| 'that pays for this session cannot pay right now: ' || v_text, 4000));
		end if;
$new$);

select pg_temp.cis_replace('public.qorpera_reply_surface_session(uuid,text,boolean,uuid,text)'::regprocedure, sides.old, sides.new)
from (values ($old$			pending_steer = true,
$old$, $new$			pending_steer = true,
			lease_expires_at = case when state = 'queued' and claude_binding_id is not null then null else lease_expires_at end,
$new$),
	($old$'interrupt');
begin$old$, $new$'interrupt');
	v_claude uuid;
begin$new$),
	($old$	v_user_id := public.qorpera_assert_surface_member(v_peek.profile_id, true);
$old$, $new$	v_user_id := public.qorpera_assert_surface_member(v_peek.profile_id, true);
	if v_peek.claude_binding_id is not null then
		if public.qorpera_claude_binding_owner(v_peek.claude_binding_id) is distinct from v_user_id then
			raise exception 'This session runs on %. Start your own session to go on.',
				public.qorpera_claude_owner_words(v_peek.profile_id, v_peek.claude_binding_id) using errcode = '55000';
		end if;
		v_claude := public.qorpera_claude_binding_for_owner(v_peek.profile_id, v_user_id, v_peek.claude_binding_id);
	end if;
$new$),
	($old$	-- WHY: after the session lock, so the sponsor binding is locked in the same order as the enqueue takes it.
	if exists ($old$, $new$	if v_claude is not null then
		update public.qorpera_surface_sessions set claude_binding_id = v_claude
		where id = p_session_id and claude_binding_id is distinct from v_claude;
		update public.qorpera_missions set claude_binding_id = v_claude
		where id = v_session.mission_id and claude_binding_id = v_session.claude_binding_id
			and claude_binding_id is distinct from v_claude;
	-- WHY: after the session lock, so the sponsor binding is locked in the same order as the enqueue takes it.
	elsif exists ($new$)) as sides(old, new);

select pg_temp.cis_replace('public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text,uuid)'::regprocedure,
	sides.old, sides.new)
from (values ($old$			pending_steer = true,
$old$, $new$			pending_steer = true,
			lease_expires_at = case when state = 'queued' and claude_binding_id is not null then null else lease_expires_at end,
$new$),
	($old$	v_job_id uuid;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id, true);
$old$, $new$	v_job_id uuid;
	v_claude uuid := public.qorpera_surface_steer_payer(p_profile_id, p_session_id, p_run_id);
begin
$new$),
	($old$	insert into public.qorpera_surface_session_messages(
		profile_id, session_id, author_kind, author_user_id, author_label, body, change_id
	)
$old$, $new$	if v_claude is not null and (v_mode = 'interrupt' or v_session.state not in ('queued', 'running')
		or public.qorpera_claude_binding_state(p_profile_id, v_session.claude_binding_id) ->> 'state' in ('ended', 'off')) then
		update public.qorpera_surface_sessions set claude_binding_id = v_claude
		where id = p_session_id and claude_binding_id is distinct from v_claude;
		update public.qorpera_missions set claude_binding_id = v_claude
		where id = v_session.mission_id and claude_binding_id = v_session.claude_binding_id
			and claude_binding_id is distinct from v_claude;
	end if;

	insert into public.qorpera_surface_session_messages(
		profile_id, session_id, author_kind, author_user_id, author_label, body, change_id
	)
$new$)) as sides(old, new);

create function public.qorpera_surface_repair_payer(p_profile_id uuid, p_change_ids uuid[], p_member_user_id uuid, p_in_person boolean)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare v_newest uuid; v_owner uuid; v_owners integer; v_all boolean; v_any boolean;
begin
	select (array_agg(session.claude_binding_id order by change.created_at desc, change.seq desc))[1],
		count(distinct public.qorpera_claude_binding_owner(session.claude_binding_id))::integer,
		bool_and(session.claude_binding_id is not null), bool_or(session.claude_binding_id is not null)
	into v_newest, v_owners, v_all, v_any
	from public.qorpera_surface_changes as change
	join public.qorpera_surface_sessions as session on session.id = change.session_id
	where change.id = any(p_change_ids);
	if v_all and v_owners = 1 then
		v_owner := public.qorpera_claude_binding_owner(v_newest);
		if p_in_person and p_member_user_id = v_owner then
			return public.qorpera_claude_binding_for_owner(p_profile_id, v_owner, v_newest);
		elsif p_member_user_id is null or not p_in_person then
			return v_newest;
		end if;
	end if;
	if p_in_person and p_member_user_id is not null then
		return public.qorpera_member_interface_payer(p_profile_id, p_member_user_id);
	end if;
	if v_any then
		raise exception 'These changes are paid for by different accounts. Combine them yourself to go on.' using errcode = 'QSR01';
	end if;
	return null;
end $$;

create function public.qorpera_surface_repair_held_up(p_session_id uuid, p_member_user_id uuid)
returns public.qorpera_surface_sessions language sql volatile security definer set search_path = '' as $$
	select session.* from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.is_internal and session.state in ('reconciling', 'reconciling_running')
		and case when session.claude_binding_id is null then false
			else public.qorpera_claude_binding_owner(session.claude_binding_id) is distinct from p_member_user_id
				and public.qorpera_claude_binding_state(session.profile_id, session.claude_binding_id) ->> 'state' <> 'ok' end
		and not exists (select 1 from public.qorpera_wake_occurrences as wake
			join public.qorpera_execution_runs as run on run.id = wake.run_id
			join public.qorpera_runner_jobs as job on job.id = run.job_id and job.run_id = run.id
			where wake.id = session.wake_id and job.status = 'leased' and job.lease_expires_at > clock_timestamp())
	for update of session skip locked
$$;

create function public.qorpera_surface_member_can_pay(p_surface public.qorpera_surfaces, p_user_id uuid)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare v_paid jsonb; v_binding uuid; v_version bigint;
begin
	if p_surface.source_kind = 'code_repo'
		or (p_surface.source_kind in ('folder', 'native_ops') and public.qorpera_surface_studio_ops_coding_ready()) then
		v_paid := public.qorpera_surface_resolve_coding_sponsor(p_surface.profile_id,
			(select cofounder.environment_id from public.qorpera_company_cofounders as cofounder
				where cofounder.profile_id = p_surface.profile_id limit 1), p_user_id, true);
		if v_paid ->> 'status' is distinct from 'ok' then return false; end if;
		v_binding := nullif(v_paid ->> 'bindingId', '')::uuid;
		v_version := nullif(v_paid ->> 'version', '')::bigint;
	else
		v_paid := public.qorpera_surface_resolve_sponsor(p_surface.profile_id, p_user_id);
		v_binding := nullif(v_paid ->> 'sponsorBindingId', '')::uuid;
		v_version := nullif(v_paid ->> 'sponsorVersion', '')::bigint;
	end if;
	return v_binding is not null and not public.qorpera_sponsor_waits_for_usage_limit(v_binding, v_version);
exception when others then
	raise warning 'qorpera_surface_member_can_pay: % (%)', sqlerrm, sqlstate;
	return false;
end $$;

create function public.qorpera_surface_note_unpaid_repair(p_change_ids uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare v_session record;
	v_note constant text := 'These changes overlap and are paid for by different accounts, so nothing combines them by itself. '
		|| 'Combine them yourself to go on.';
begin
	for v_session in select session.id, session.profile_id from public.qorpera_surface_sessions as session
		where session.claude_binding_id is not null and session.id in (select change.session_id
			from public.qorpera_surface_changes as change where change.id = any(p_change_ids))
		order by session.id for key share skip locked loop
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		select v_session.profile_id, v_session.id, 'system', v_note
		where not exists (select 1 from public.qorpera_surface_session_messages as earlier
			where earlier.session_id = v_session.id and earlier.author_kind = 'system' and earlier.body = v_note
				and earlier.created_at > clock_timestamp() - interval '1 hour');
	end loop;
exception when others then
	raise warning 'qorpera_surface_note_unpaid_repair: % (%)', sqlerrm, sqlstate;
end $$;

create function public.qorpera_surface_hold_unpaid_repair(p_surface_id uuid, p_change_ids uuid[], p_conflict_paths text[])
returns public.qorpera_surface_reconciliations language plpgsql security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_key jsonb; v_row public.qorpera_surface_reconciliations%rowtype;
begin
	perform public.qorpera_surface_note_unpaid_repair(p_change_ids);
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	v_key := public.qorpera_surface_reconciliation_key(v_surface, p_change_ids);
	insert into public.qorpera_surface_reconciliations as held(profile_id, surface_id, composition_key, base_fingerprint,
		selected_change_ids, status, conflict_paths, error_detail)
	values (v_surface.profile_id, p_surface_id, v_key ->> 'compositionKey', v_key ->> 'baseFingerprint',
		array(select id::uuid from jsonb_array_elements_text(v_key -> 'orderedChangeIds') with ordinality as listed(id, place)
			order by place), 'failed',
		array(select distinct left(btrim(path), 512) from unnest(coalesce(p_conflict_paths, '{}'::text[])) as path
			where btrim(path) <> '' order by 1 limit 500),
		'These changes are paid for by different accounts. Combine them yourself to go on.')
	on conflict (surface_id, composition_key) do update set status = 'failed', session_id = null,
		selected_change_ids = excluded.selected_change_ids, conflict_paths = excluded.conflict_paths,
		error_detail = excluded.error_detail, reconciled_patch_manifest = null, reconciled_commit_sha = null,
		reconciled_tree_sha = null, auto_approve_after = false, auto_publish_after = false,
		expires_at = excluded.expires_at, updated_at = excluded.updated_at
	where held.status = 'failed' or held.expires_at <= clock_timestamp()
	returning * into v_row;
	if v_row.id is null then
		select * into v_row from public.qorpera_surface_reconciliations
		where surface_id = p_surface_id and composition_key = v_key ->> 'compositionKey';
	end if;
	return v_row;
end $$;

select pg_temp.cis_arguments(
	'public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean)'::regprocedure,
	'p_retry_failed boolean DEFAULT false', 'p_in_person boolean DEFAULT true, p_follows_session_id uuid DEFAULT NULL::uuid');
select pg_temp.cis_replace(
	'public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean,boolean,uuid)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_sup record;
begin$old$, $new$	v_sup record;
	v_claude uuid;
	v_claude_model text;
	v_claude_effort text;
	v_in_person boolean := coalesce(p_in_person, true) and p_requester_user_id is not null;
	v_follows public.qorpera_surface_sessions%rowtype;
	v_held public.qorpera_surface_sessions%rowtype;
begin$new$),
	($old$	if v_existing.id is not null and v_existing.expires_at > v_now then
$old$, $new$	if v_existing.status in ('queued', 'running') and v_in_person and exists (select 1 from public.qorpera_profile_members as member
		where member.profile_id = v_surface.profile_id and member.user_id = p_requester_user_id) then
		v_held := public.qorpera_surface_repair_held_up(v_existing.session_id, p_requester_user_id);
		if v_held.id is not null then
			v_claude := public.qorpera_surface_repair_payer(v_surface.profile_id, v_ordered_ids, p_requester_user_id, true);
			if not (case when v_claude is null then public.qorpera_surface_member_can_pay(v_surface, p_requester_user_id)
				else public.qorpera_claude_binding_state(v_surface.profile_id, v_claude) ->> 'state' = 'ok' end) then
				v_held := null;
			else
				v_auto_approve := v_auto_approve or v_existing.auto_approve_after;
				v_auto_publish := v_auto_publish or v_existing.auto_publish_after;
				update public.qorpera_surface_sessions set state = 'discarded', lease_token = null, lease_expires_at = null,
					wake_id = null, closed_at = v_now, updated_at = v_now
				where id = v_held.id;
			end if;
		end if;
	end if;
	if v_existing.id is not null and v_held.id is null and (v_existing.expires_at > v_now
		or (v_existing.status in ('queued', 'running') and exists (select 1 from public.qorpera_surface_sessions as session
			where session.id = v_existing.session_id and session.claude_binding_id is not null
				and session.state in ('reconciling', 'reconciling_running')))) then
$new$),
	($old$		) into v_requester;
	end if;
$old$, $new$		) into v_requester;
	end if;
	v_in_person := v_in_person and v_explicit_member;
	if not v_in_person then
		select session.* into v_follows from public.qorpera_surface_sessions as session
		where session.id = coalesce(p_follows_session_id, (select repair.session_id from public.qorpera_surface_reconciliations as repair
				where repair.surface_id = p_surface_id and repair.composition_key <> v_comp_key and repair.status in ('queued', 'running')
					and repair.selected_change_ids @> v_ordered_ids and repair.selected_change_ids <@ v_ordered_ids
				order by repair.created_at desc, repair.id desc limit 1))
			and (session.claude_binding_id is not null or coalesce((session.origin_ref ->> 'inPerson')::boolean, false));
	end if;
	if v_follows.claude_binding_id is not null then
		v_claude := v_follows.claude_binding_id;
		v_claude_model := v_follows.claude_model;
		v_claude_effort := v_follows.claude_effort;
		v_requester := public.qorpera_claude_binding_owner(v_claude);
		v_in_person := coalesce((v_follows.origin_ref ->> 'inPerson')::boolean, false);
		v_explicit_member := v_explicit_member and p_requester_user_id = v_requester;
	elsif v_follows.id is not null and v_follows.created_by_user_id is not null and exists (
		select 1 from public.qorpera_surface_changes as change
		join public.qorpera_surface_sessions as session on session.id = change.session_id and session.claude_binding_id is not null
		where change.id = any(v_ordered_ids)) then
		v_claude := null;
		v_requester := v_follows.created_by_user_id;
		v_in_person := true;
		v_explicit_member := v_explicit_member and p_requester_user_id = v_requester;
	elsif v_follows.id is not null then
		v_claude := null;
		v_in_person := v_explicit_member and v_requester is not distinct from v_follows.created_by_user_id;
	else
		v_claude := public.qorpera_surface_repair_payer(v_surface.profile_id, v_ordered_ids,
			case when v_explicit_member then v_requester end, v_in_person);
		if v_claude is not null then
			v_requester := public.qorpera_claude_binding_owner(v_claude);
			v_explicit_member := v_explicit_member and (v_in_person or p_requester_user_id = v_requester);
			select coalesce(worker.claude_model, session.claude_model), coalesce(worker.claude_effort, session.claude_effort)
			into v_claude_model, v_claude_effort
			from public.qorpera_surface_changes as change
			join public.qorpera_surface_sessions as session on session.id = change.session_id and session.claude_binding_id is not null
			left join public.qorpera_runtime_workers as worker on worker.id = session.worker_id
			where change.id = any(v_ordered_ids) order by change.created_at desc, change.seq desc limit 1;
		end if;
	end if;
$new$),
	($old$		created_by_user_id, turn_requested_by_user_id, state, base_sha, has_active_chat, is_internal
	)$old$, $new$		created_by_user_id, turn_requested_by_user_id, state, base_sha, has_active_chat, is_internal,
		claude_binding_id, claude_model, claude_effort
	)$new$),
	($old$			'silent', true,
$old$, $new$			'silent', true,
			'inPerson', v_in_person,
$new$),
	($old$		case when v_explicit_member then 'member' else 'cofounder' end,
$old$, $new$		case when v_explicit_member or v_in_person then 'member' else 'cofounder' end,
$new$),
	($old$v_surface.live_head_sha), false, true
	)$old$, $new$v_surface.live_head_sha), false, true,
		v_claude, v_claude_model, v_claude_effort
	)$new$)) as sides(old, new);
select pg_temp.cis_replace(
	'public.qorpera_record_surface_change(uuid,text,text,text,text,text,uuid[],text[],jsonb,jsonb,boolean,text,text,uuid,text)'::regprocedure,
	sides.old, sides.new)
from (values ($old$								v_rec.created_by_user_id,
								true,
								false
$old$, $new$								v_rec.created_by_user_id,
								true,
								false,
								false,
								v_session.id
$new$),
	($old$							'changeIds', to_jsonb(v_rec.selected_change_ids),
							'autoPublish', (v_surface.auto_publish or coalesce(v_rec.auto_publish_after, false))
$old$, $new$							'changeIds', to_jsonb(v_rec.selected_change_ids),
							'autoPublish', (v_surface.auto_publish or coalesce(v_rec.auto_publish_after, false)),
							'inPerson', coalesce((v_session.origin_ref ->> 'inPerson')::boolean, false)
$new$),
	($old$									v_rec.created_by_user_id,
									true,
									true
$old$, $new$									v_rec.created_by_user_id,
									true,
									true,
									false,
									v_session.id
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_surface_complete_preview(uuid,text,text,uuid,jsonb,text,uuid)'::regprocedure,
	$old$		exception when others then
			v_next_status := 'failed';$old$,
	$new$		exception when others then
			if sqlstate = 'QSR01' then
				begin
					perform public.qorpera_surface_hold_unpaid_repair(v_row.surface_id, v_row.selected_change_ids, v_conflict_paths);
				exception when others then
					null;
				end;
			end if;
			v_next_status := 'failed';$new$);
select pg_temp.cis_replace('public.qorpera_ensure_surface_reconciliation(uuid,uuid[],text[],boolean)'::regprocedure,
	$old$	v_rec := public.qorpera_surface_enqueue_silent_reconciliation(
		p_surface_id, p_change_ids, p_conflict_paths, v_user_id, false, coalesce(p_retry, false)
	);
$old$, $new$	begin
		v_rec := public.qorpera_surface_enqueue_silent_reconciliation(
			p_surface_id, p_change_ids, p_conflict_paths, v_user_id, false, coalesce(p_retry, false), coalesce(p_retry, false)
		);
	exception when sqlstate 'QSR01' then
		v_rec := public.qorpera_surface_hold_unpaid_repair(p_surface_id, p_change_ids, p_conflict_paths);
	end;
$new$);
select pg_temp.cis_replace('public.qorpera_surface_complete_merge(uuid,text,text,text,uuid,text[],text,jsonb,uuid)'::regprocedure,
	sides.old, sides.new)
from (values ('v_job.requested_by_user_id, true, false', $new$v_job.requested_by_user_id, true, false, not v_direct_apply_job
							and coalesce((v_job.payload ->> 'inPerson')::boolean, true)$new$),
	('v_job.requested_by_user_id, true, true', $new$v_job.requested_by_user_id, true, true, not v_direct_apply_job
							and coalesce((v_job.payload ->> 'inPerson')::boolean, true)$new$),
	($old$	v_direct_apply_job boolean := false;
$old$, $new$	v_direct_apply_job boolean := false;
	v_claude_refused boolean := false;
$new$),
	($old$				exception when others then
					v_rec := null;
$old$, $new$				exception when others then
					v_rec := null;
					v_claude_refused := sqlstate = 'PGRST' and sqlerrm like '%"QRC04"%';
$new$),
	($old$				elsif v_rec.id is null or v_rec.status in ('failed', 'ready') then
					insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
					select distinct
						v_job.profile_id,
						affected.sid,
						'system',
						'Could not apply this change automatically. Try approving again.'
$old$, $new$				elsif v_rec.id is null or v_rec.status in ('failed', 'ready') then
					insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
					select distinct
						v_job.profile_id,
						affected.sid,
						'system',
						case when v_claude_refused then 'These changes overlap, and the Claude login of the member who approved cannot pay '
							|| 'for combining them right now. They can sign in to Claude in Settings, then approve again.'
							else 'Could not apply this change automatically. Try approving again.' end
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_surface_enqueue_chain_reconciliation(uuid,uuid)'::regprocedure,
	$old$	exception when others then
		null;$old$,
	$new$	exception when sqlstate 'QSR01' then
		perform public.qorpera_surface_note_unpaid_repair(v_chain_ids);
	when others then
		null;$new$);
select pg_temp.cis_replace('public.qorpera_surface_enqueue_standalone_dependents(uuid,uuid[])'::regprocedure,
	$old$		exception when others then
			null;$old$,
	$new$		exception when sqlstate 'QSR01' then
			perform public.qorpera_surface_note_unpaid_repair(v_target_ids);
		when others then
			null;$new$);
select pg_temp.cis_replace('public.qorpera_surface_update_rebased_changes(uuid,uuid,text,jsonb,uuid,text[])'::regprocedure,
	$old$			exception when others then
				null;$old$,
	$new$			exception when sqlstate 'QSR01' then
				perform public.qorpera_surface_note_unpaid_repair(array[p_conflicted_change_id]);
			when others then
				null;$new$);

select pg_temp.cis_arguments(
	'public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[])'::regprocedure,
	$last$p_claimed_paths text[] DEFAULT '{}'::text[]$last$,
	'p_claude_binding_id uuid DEFAULT NULL::uuid, p_claude_model text DEFAULT NULL::text, p_claude_effort text DEFAULT NULL::text');
select pg_temp.cis_replace(
	'public.qorpera_service_start_surface_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[],uuid,text,text)'::regprocedure,
	sides.old, sides.new)
from (values ($old$				notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths
			)$old$, $new$				notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths,
				claude_binding_id, claude_model, claude_effort
			)$new$),
	($old$p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths
			)$old$, $new$p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths,
				p_claude_binding_id, p_claude_model, p_claude_effort
			)$new$),
	($old$			notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths
		)$old$, $new$			notify_on_ready, callback_agent_id, mission_id, parent_run_id, review_policy, claimed_paths,
			claude_binding_id, claude_model, claude_effort
		)$new$),
	($old$p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths
		)$old$, $new$p_mission_id, p_parent_run_id, v_review_policy, v_claimed_paths,
			p_claude_binding_id, p_claude_model, p_claude_effort
		)$new$)) as sides(old, new);

select pg_temp.cis_replace(
	'public.qorpera_native_surface_start_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[])'::regprocedure,
	sides.old, sides.new)
from (values ($old$'cofounder');
begin
	if exists (select 1 from public.qorpera_execution_runs as run where run.id = p_parent_run_id
		and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
		raise exception 'Interface sessions from a conversation on Claude are not open yet' using errcode = '55000';
	end if;
$old$, $new$'cofounder');
	v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_parent_run_id);
begin
	perform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);
	perform public.qorpera_interface_mission_takes_payer(p_profile_id, p_mission_id, v_payer);
$new$),
	($old$p_parent_run_id, p_review_policy, p_claimed_paths
	);$old$, $new$p_parent_run_id, p_review_policy, p_claimed_paths,
		(v_payer ->> 'binding')::uuid, v_payer ->> 'model', v_payer ->> 'effort'
	);$new$)) as sides(old, new);

select pg_temp.cis_replace(
	'public.qorpera_native_spawn_cross_surface_session(uuid,uuid,text,text,text,uuid,uuid,text[],text,uuid)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_result jsonb;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id, false);
$old$, $new$	v_result jsonb;
	v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id);
begin
	perform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);
	perform public.qorpera_interface_mission_takes_payer(p_profile_id, p_mission_id, v_payer);
$new$),
	($old$		p_mission_id,
		null,
$old$, $new$		p_mission_id,
		case when v_payer is not null then p_run_id end,
$new$),
	($old$		coalesce(p_claimed_paths, '{}'::text[])
	);$old$, $new$		coalesce(p_claimed_paths, '{}'::text[]),
		(v_payer ->> 'binding')::uuid, v_payer ->> 'model', v_payer ->> 'effort'
	);$new$)) as sides(old, new);

select pg_temp.cis_replace('public.qorpera_native_mission_create(uuid,text,text,uuid,jsonb,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_mission public.qorpera_missions%rowtype;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id);
$old$, $new$	v_mission public.qorpera_missions%rowtype;
	v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id);
begin
$new$),
	($old$goal, status, owner_agent_id, contracts_path
	)$old$, $new$goal, status, owner_agent_id, contracts_path, claude_binding_id, claude_model, claude_effort
	)$new$),
	($old$		'QorperaOS/missions/' || v_mission_id::text || '/contracts'
	)$old$, $new$		'QorperaOS/missions/' || v_mission_id::text || '/contracts',
		(v_payer ->> 'binding')::uuid, v_payer ->> 'model', v_payer ->> 'effort'
	)$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_native_mission_add_tasks(uuid,uuid,jsonb,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$declare v_mission public.qorpera_missions%rowtype;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id);$old$,
	$new$declare v_mission public.qorpera_missions%rowtype; v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id);
begin
	perform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);$new$),
	($old$	perform public.qorpera_mission_insert_tasks($old$,
	$new$	perform public.qorpera_interface_mission_takes_payer(p_profile_id, v_mission.id, v_payer);
	perform public.qorpera_mission_insert_tasks($new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_mission_dispatch_ready_tasks(uuid)'::regprocedure,
	$old$			v_task.claimed_paths
		);$old$, $new$			v_task.claimed_paths,
			v_mission.claude_binding_id, v_mission.claude_model, v_mission.claude_effort
		);$new$);

select pg_temp.cis_replace('public.qorpera_native_host_dispatch(uuid,text,text,jsonb,text)'::regprocedure,
	$old$		p_args := p_args || jsonb_build_object('p_run_id', v_run.id);
	end if;
$old$, $new$		p_args := p_args || jsonb_build_object('p_run_id', v_run.id);
	end if;
	if p_name = 'qorpera_native_surface_start_session' then
		if coalesce(p_args ->> 'p_parent_run_id', v_run.id::text) <> v_run.id::text then
			raise exception 'native host call is refused' using errcode = '42501'; end if;
		p_args := p_args || jsonb_build_object('p_parent_run_id', v_run.id);
	end if;
$new$);

select pg_temp.cis_replace(
	'public.qorpera_start_surface_session(uuid,text,text,text,text,jsonb,integer,text,text[],text)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_supersede_key text := nullif(lower(btrim(coalesce(p_supersede_key, ''))), '');
begin$old$, $new$	v_supersede_key text := nullif(lower(btrim(coalesce(p_supersede_key, ''))), '');
	v_claude uuid;
begin$new$),
	($old$	v_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);
$old$, $new$	v_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);
	v_claude := public.qorpera_member_interface_payer(v_surface.profile_id, v_user_id);
$new$),
	($old$				created_by_user_id, state, base_sha, supersede_key
			)$old$, $new$				created_by_user_id, state, base_sha, supersede_key, claude_binding_id
			)$new$),
	($old$				v_user_id, 'queued', v_surface.live_head_sha, v_supersede_key
			)$old$, $new$				v_user_id, 'queued', v_surface.live_head_sha, v_supersede_key, v_claude
			)$new$),
	($old$preview_base_change_ids, created_by_user_id, state, base_sha, supersede_key
		)$old$, $new$preview_base_change_ids, created_by_user_id, state, base_sha, supersede_key, claude_binding_id
		)$new$),
	($old$v_preview_base_ids, v_user_id, 'queued', v_surface.live_head_sha, v_supersede_key
		)$old$, $new$v_preview_base_ids, v_user_id, 'queued', v_surface.live_head_sha, v_supersede_key, v_claude
		)$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_spawn_cross_surface_session(uuid,text,text,text,jsonb)'::regprocedure, sides.old, sides.new)
from (values ($old$created_by_user_id, state, base_sha, mission_id, review_policy
	)$old$, $new$created_by_user_id, state, base_sha, mission_id, review_policy, claude_binding_id
	)$new$),
	($old$case when v_mission_id is null then 'none' else 'checks_only' end
	)$old$, $new$case when v_mission_id is null then 'none' else 'checks_only' end,
		public.qorpera_member_interface_payer(v_source.profile_id, v_user_id)
	)$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_reconcile_surface_changes(uuid,uuid[])'::regprocedure, sides.old, sides.new)
from (values ($old$		created_by_user_id, state, base_sha
	)$old$, $new$		created_by_user_id, state, base_sha, claude_binding_id
	)$new$),
	($old$		v_user_id, 'reconciling', v_surface.live_head_sha
	)$old$, $new$		v_user_id, 'reconciling', v_surface.live_head_sha,
		public.qorpera_surface_repair_payer(v_surface.profile_id, p_change_ids, v_user_id, true)
	)$new$)) as sides(old, new);

create function public.qorpera_surface_automation_claude_binding(p_automation public.qorpera_surface_automations)
returns uuid language plpgsql volatile security definer set search_path = '' set lock_timeout = '500ms' as $$
declare v_state text := public.qorpera_claude_binding_state(p_automation.profile_id, p_automation.claude_binding_id) ->> 'state';
	v_binding uuid;
begin
	if v_state = 'off' then return null; end if;
	if v_state <> 'ended' then return p_automation.claude_binding_id; end if;
	v_binding := (public.qorpera_member_claude_selection(p_automation.profile_id, p_automation.owner_user_id)
		->> 'sponsorBindingId')::uuid;
	if v_binding is not null then
		update public.qorpera_surface_automations set claude_binding_id = v_binding
		where id = p_automation.id and owner_user_id = p_automation.owner_user_id;
	end if;
	return v_binding;
exception when others then
	raise warning 'qorpera_surface_automation_claude_binding: % (%)', sqlerrm, sqlstate;
	return null;
end $$;
create function public.qorpera_surface_automation_waits(p_automation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_sessions as session
		where session.origin_ref ->> 'automationId' = p_automation_id::text and session.claude_binding_id is not null
			and session.state in ('queued', 'running', 'reconciling', 'reconciling_running')
			and public.qorpera_claude_binding_owner(session.claude_binding_id) = (select automation.owner_user_id
				from public.qorpera_surface_automations as automation where automation.id = p_automation_id))
$$;
create or replace function public.qorpera_native_surface_manage_automation(p_profile_id uuid, p_action text,
	p_automation_id uuid default null, p_title text default null, p_prompt text default null,
	p_schedule_summary text default null, p_target_surface_slug text default null, p_enabled boolean default null,
	p_run_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_changes boolean := p_action = 'create' or p_action = 'update' and (p_enabled is distinct from false
		or nullif(btrim(coalesce(p_title, '')), '') is not null or nullif(btrim(coalesce(p_prompt, '')), '') is not null
		or nullif(btrim(coalesce(p_schedule_summary, '')), '') is not null
		or nullif(btrim(coalesce(p_target_surface_slug, '')), '') is not null);
	v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_run_id, v_changes);
	v_row public.qorpera_surface_automations%rowtype; v_result jsonb;
begin
	if p_action = 'create' and v_payer is not null and nullif(btrim(coalesce(p_target_surface_slug, '')), '') is null then
		raise exception 'A company-wide automation cannot be saved from a conversation on Claude yet' using errcode = '55000';
	end if;
	if p_action = 'update' and v_changes then
		select * into v_row from public.qorpera_surface_automations
		where id = p_automation_id and profile_id = p_profile_id for update;
		if v_row.id is not null and ((v_row.claude_binding_id is null) <> (v_payer is null)
			or (v_payer is not null and v_row.owner_user_id is distinct from (v_payer ->> 'owner')::uuid)) then
			raise exception 'This automation is not paid by the account this conversation runs on. It can be paused or deleted from here, or changed in the Interface.'
				using errcode = '55000';
		end if;
	end if;
	v_result := public.qorpera_service_manage_surface_automation(
		p_profile_id, p_action, p_automation_id, p_title, p_prompt, p_schedule_summary, p_target_surface_slug, p_enabled
	);
	if v_payer is not null and (p_action = 'create' or v_row.id is not null) then
		update public.qorpera_surface_automations set owner_user_id = (v_payer ->> 'owner')::uuid,
			created_by_user_id = coalesce(created_by_user_id, (v_payer ->> 'owner')::uuid),
			claude_binding_id = (v_payer ->> 'binding')::uuid, claude_model = v_payer ->> 'model', claude_effort = v_payer ->> 'effort'
		where id = (v_result ->> 'id')::uuid and profile_id = p_profile_id;
	end if;
	return v_result;
end $$;

select pg_temp.cis_replace('public.qorpera_create_surface_automation(uuid,text,text,text,text)'::regprocedure, sides.old, sides.new)
from (values ($old$last_outcome_summary, next_run_at, created_by_user_id
	)$old$, $new$last_outcome_summary, next_run_at, created_by_user_id, claude_binding_id
	)$new$),
	($old$		v_user_id
	)
	returning * into v_row;$old$, $new$		v_user_id,
		case when v_target is not null then public.qorpera_member_interface_payer(p_company_id, v_user_id) end
	)
	returning * into v_row;$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_update_surface_automation(uuid,text,text,text,text,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_target text;
begin$old$, $new$	v_target text;
	v_user uuid;
	v_claude uuid;
begin$new$),
	($old$	perform public.qorpera_assert_surface_member(v_row.profile_id, true);
$old$, $new$	v_user := public.qorpera_assert_surface_member(v_row.profile_id, true);
$new$),
	($old$		else v_row.target_surface_slug
	end;
$old$, $new$		else v_row.target_surface_slug
	end;
	v_claude := v_row.claude_binding_id;
	if v_row.claude_binding_id is not null and (v_target is distinct from v_row.target_surface_slug
		or coalesce(nullif(btrim(coalesce(p_prompt, '')), ''), v_row.prompt) is distinct from v_row.prompt
		or coalesce(nullif(btrim(coalesce(p_schedule_summary, '')), ''), v_row.schedule_summary)
			is distinct from v_row.schedule_summary) then
		if v_user is distinct from v_row.owner_user_id then
			raise exception 'This automation runs on %. Only they can change it or switch it on.',
				public.qorpera_claude_owner_words(v_row.profile_id, v_row.claude_binding_id) using errcode = '55000';
		end if;
		v_claude := case when v_target is not null
			then public.qorpera_claude_binding_for_owner(v_row.profile_id, v_user, v_row.claude_binding_id) end;
	elsif v_row.target_surface_slug is null and v_target is not null and v_user = v_row.owner_user_id then
		v_claude := public.qorpera_member_interface_payer(v_row.profile_id, v_user);
	end if;
$new$),
	($old$		target_surface_slug = v_target,
$old$, $new$		target_surface_slug = v_target,
		claude_binding_id = v_claude,
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_toggle_automation(uuid,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_routine_profile uuid;
begin$old$, $new$	v_routine_profile uuid;
	v_user uuid;
begin$new$),
	($old$		perform public.qorpera_assert_surface_member(v_auto.profile_id, true);
		update public.qorpera_surface_automations
		set
$old$, $new$		v_user := public.qorpera_assert_surface_member(v_auto.profile_id, true);
		if v_auto.claude_binding_id is not null and coalesce(p_enabled, false) then
			if v_user is distinct from v_auto.owner_user_id then
				raise exception 'This automation runs on %. Only they can change it or switch it on.',
					public.qorpera_claude_owner_words(v_auto.profile_id, v_auto.claude_binding_id) using errcode = '55000';
			end if;
			v_auto.claude_binding_id := public.qorpera_claude_binding_for_owner(v_auto.profile_id, v_user, v_auto.claude_binding_id);
		end if;
		update public.qorpera_surface_automations
		set
			claude_binding_id = v_auto.claude_binding_id,
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_offer_surface_automation(uuid,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_offer_id uuid;
begin$old$, $new$	v_offer_id uuid;
	v_claude uuid;
begin$new$),
	($old$	if v_row.owner_user_id is null and p_to_user_id = v_actor then
		update public.qorpera_surface_automations
		set owner_user_id = v_actor, status = case
				when status not in ('idle', 'needs_attention') then status
$old$, $new$	if v_row.owner_user_id is null and p_to_user_id = v_actor then
		if v_row.target_surface_slug is not null then
			v_claude := public.qorpera_member_interface_payer(v_row.profile_id, v_actor);
		end if;
		update public.qorpera_surface_automations
		set owner_user_id = v_actor, claude_binding_id = v_claude, claude_model = null, claude_effort = null, status = case
				when status not in ('idle', 'needs_attention') then status
				when v_claude is not null then 'idle'
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_answer_surface_automation_offer(uuid,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_status text;
begin$old$, $new$	v_status text;
	v_claude uuid;
begin$new$),
	($old$			update public.qorpera_surface_automations
			set owner_user_id = v_offer.to_user_id,
				status = case
					when status not in ('idle', 'needs_attention') then status
$old$, $new$			if v_row.target_surface_slug is not null then
				v_claude := public.qorpera_member_interface_payer(v_row.profile_id, v_offer.to_user_id);
			end if;
			update public.qorpera_surface_automations
			set owner_user_id = v_offer.to_user_id, claude_binding_id = v_claude, claude_model = null, claude_effort = null,
				status = case
					when status not in ('idle', 'needs_attention') then status
					when v_claude is not null then 'idle'
$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_surface_claim_due_automations(integer)'::regprocedure, sides.old, sides.new)
from (values ($old$		begin
			v_problem := public.qorpera_surface_automation_payer_problem(
				v_auto.profile_id, v_auto.owner_user_id, v_auto.target_surface_slug
			);$old$, $new$		if v_auto.claude_binding_id is not null and public.qorpera_surface_automation_waits(v_auto.id) then
			update public.qorpera_surface_automations set last_run_at = v_auto.prior_run_at where id = v_auto.id;
			continue;
		end if;
		begin
			if v_auto.claude_binding_id is not null then
				v_auto.claude_binding_id := public.qorpera_surface_automation_claude_binding(automation)
					from public.qorpera_surface_automations as automation where automation.id = v_auto.id;
				v_problem := case when v_auto.claude_binding_id is null then 'no_login' end;
			else
				v_problem := public.qorpera_surface_automation_payer_problem(
					v_auto.profile_id, v_auto.owner_user_id, v_auto.target_surface_slug
				);
			end if;$new$),
	($old$origin_kind, origin_label, origin_ref, created_by_user_id, state, base_sha
				)$old$, $new$origin_kind, origin_label, origin_ref, created_by_user_id, state, base_sha,
					claude_binding_id, claude_model, claude_effort
				)$new$),
	($old$					'queued', v_surface.live_head_sha
				)$old$, $new$					'queued', v_surface.live_head_sha,
					v_auto.claude_binding_id, v_auto.claude_model, v_auto.claude_effort
				)$new$)) as sides(old, new);
select pg_temp.cis_replace('public.qorpera_surface_trigger_automation(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_problem := public.qorpera_surface_automation_payer_problem(v_auto.profile_id, v_auto.owner_user_id, v_auto.target_surface_slug);$old$,
	$new$	if v_auto.claude_binding_id is not null then
		select * into v_auto from public.qorpera_surface_automations where id = p_automation_id for update;
		if v_auto.id is null or not v_auto.enabled or v_auto.target_surface_slug is null then
			return jsonb_build_object('status', 'skipped', 'reason', 'not_found_or_disabled');
		end if;
	end if;
	if v_auto.claude_binding_id is not null then
		if public.qorpera_surface_automation_waits(v_auto.id) then
			raise exception 'This automation is still working on its last run. It can start again when that is done.'
				using errcode = '55000';
		end if;
		v_auto.claude_binding_id := public.qorpera_surface_automation_claude_binding(v_auto);
		v_problem := case when v_auto.claude_binding_id is null then 'no_login' end;
	else
		v_problem := public.qorpera_surface_automation_payer_problem(v_auto.profile_id, v_auto.owner_user_id, v_auto.target_surface_slug);
	end if;$new$),
	($old$		v_auto.title,
		null,
		null,
		null
	);$old$, $new$		v_auto.title,
		null,
		null,
		null,
		p_claude_binding_id => v_auto.claude_binding_id,
		p_claude_model => v_auto.claude_model,
		p_claude_effort => v_auto.claude_effort
	);$new$)) as sides(old, new);

select pg_temp.cis_replace('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure,
	$old$		'closedAt', p_session.closed_at
	)
$old$, $new$		'closedAt', p_session.closed_at
	) || case when p_session.claude_binding_id is null then '{}'::jsonb else jsonb_build_object('claude',
		public.qorpera_claude_binding_json(p_session.profile_id, p_session.claude_binding_id, p_session.worker_id)) end
$new$);
select pg_temp.cis_replace('public.qorpera_native_surface_inspect_session(uuid,uuid)'::regprocedure,
	$old$		'updatedAt', v_session.updated_at
	);
end$old$, $new$		'updatedAt', v_session.updated_at
	) || case when v_session.claude_binding_id is null then '{}'::jsonb else jsonb_build_object('claude',
		public.qorpera_claude_binding_json(v_session.profile_id, v_session.claude_binding_id, v_session.worker_id)) end;
end$new$);
select pg_temp.cis_replace('public.qorpera_surface_automation_json(public.qorpera_surface_automations)'::regprocedure,
	$old$			where o.status = 'open' or (o.status = 'no' and o.answered_at > clock_timestamp() - interval '1 day')
		)
	)$old$, $new$			where o.status = 'open' or (o.status = 'no' and o.answered_at > clock_timestamp() - interval '1 day')
		)
	) || case when p_row.claude_binding_id is null then '{}'::jsonb else jsonb_build_object('claude',
		public.qorpera_claude_binding_json(p_row.profile_id, p_row.claude_binding_id)) end$new$);

drop function public.qorpera_refuse_claude_interface_work(uuid, uuid, boolean);
drop function pg_temp.cis_replace(regprocedure, text, text, integer);
drop function pg_temp.cis_arguments(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_claude_binding_owner(uuid)',
		'public.qorpera_claude_binding_state(uuid,uuid)',
		'public.qorpera_claude_binding_json(uuid,uuid,uuid)',
		'public.qorpera_claude_owner_words(uuid,uuid)',
		'public.qorpera_claude_binding_for_owner(uuid,uuid,uuid)',
		'public.qorpera_member_interface_payer(uuid,uuid)',
		'public.qorpera_interface_run_payer(uuid,uuid,boolean)',
		'public.qorpera_interface_mission_payer_matches(uuid,uuid,jsonb)',
		'public.qorpera_surface_steer_payer(uuid,uuid,uuid)',
		'public.qorpera_surface_session_claude_payer_guard()',
		'public.qorpera_mission_claude_payer_guard()',
		'public.qorpera_surface_automation_claude_payer_guard()',
		'public.qorpera_surface_claude_coding(public.qorpera_surface_sessions,jsonb,public.qorpera_runtime_workers)',
		'public.qorpera_surface_claude_unavailable(uuid,uuid)',
		'public.qorpera_surface_claude_turns_wait(timestamptz,integer)',
		'public.qorpera_surface_repair_payer(uuid,uuid[],uuid,boolean)',
		'public.qorpera_surface_note_unpaid_repair(uuid[])',
		'public.qorpera_surface_hold_unpaid_repair(uuid,uuid[],text[])',
		'public.qorpera_surface_repair_held_up(uuid,uuid)',
		'public.qorpera_surface_member_can_pay(public.qorpera_surfaces,uuid)',
		'public.qorpera_claude_turn_refused_until(public.qorpera_runtime_workers)',
		'public.qorpera_interface_mission_takes_payer(uuid,uuid,jsonb)',
		'public.qorpera_surface_automation_claude_binding(public.qorpera_surface_automations)',
		'public.qorpera_surface_automation_waits(uuid)'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
