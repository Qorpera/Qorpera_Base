set local lock_timeout = '3s';

create table public.qorpera_routine_payer_choices (
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	routine_id uuid not null,
	user_id uuid not null references auth.users(id) on delete cascade,
	claude boolean not null,
	chosen_at timestamptz not null default clock_timestamp(),
	primary key (profile_id, routine_id, user_id)
);
create index qorpera_routine_payer_choices_user on public.qorpera_routine_payer_choices(user_id);
alter table public.qorpera_routine_payer_choices enable row level security;
revoke all on public.qorpera_routine_payer_choices from public, anon, authenticated, service_role, qorpera_secret_broker;

create function pg_temp.crt_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then
		raise exception '20260930993000 anchor found % time(s) in %: %', v_found, p_target, left(p_old, 120); end if;
	execute replace(v_definition, p_old, p_new);
end $$;
create function pg_temp.crt_arguments(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_name name; v_new regprocedure; v_grants text[];
begin
	if (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> 1 then
		raise exception '20260930993000 arguments differ in %', p_target; end if;
	select fn.proname, array(select distinct pg_get_userbyid(acl.grantee) from aclexplode(fn.proacl) as acl
		where acl.grantee not in (0, fn.proowner) and acl.privilege_type = 'EXECUTE') into v_name, v_grants
	from pg_proc as fn where fn.oid = p_target;
	execute format('drop function %s', p_target);
	execute replace(v_definition, p_old, p_new);
	select fn.oid::regprocedure into strict v_new from pg_proc as fn
	where fn.pronamespace = 'public'::regnamespace and fn.proname = v_name;
	execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_new);
	if cardinality(v_grants) > 0 then
		execute format('grant execute on function %s to %s', v_new,
			(select string_agg(quote_ident(role), ', ') from unnest(v_grants) as role));
	end if;
end $$;

create function public.qorpera_member_claude_linked_binding(p_profile_id uuid, p_user_id uuid)
returns table(binding_id uuid, version bigint) language sql stable security definer set search_path = '' as $$
	select (paid.state ->> 'binding')::uuid, (paid.state ->> 'version')::bigint
	from public.qorpera_claude_logins as login
	join public.qorpera_claude_login_links as link on link.login_id = login.id and link.profile_id = p_profile_id
		and link.owner_user_id = p_user_id
	join public.qorpera_provider_connections as connection on connection.id = link.connection_id and connection.status = 'active'
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = connection.id
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		and binding.profile_id = p_profile_id and binding.created_by_user_id = p_user_id and binding.status = 'active'
	cross join lateral (select public.qorpera_claude_binding_state(p_profile_id, binding.id) as state) as paid
	where login.owner_user_id = p_user_id and login.in_use and login.status = 'active'
		and paid.state ->> 'state' in ('ok', 'used_up', 'sign_in')
	order by sponsor.created_at, binding.id
	limit 1
$$;

create function public.qorpera_member_claude_may_pay(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_active_bundle_claude_engine() and public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
		and exists (select 1 from public.qorpera_claude_logins as login where login.owner_user_id = p_user_id and login.in_use
			and login.status in ('active', 'needs_sign_in'))
		and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
			and member.user_id = p_user_id and member.role in ('owner', 'admin', 'contributor'))
$$;

create or replace function public.qorpera_company_state_routine_payer(p_profile_id uuid, p_user_id uuid, p_prefer_binding uuid)
returns table(binding_id uuid, version bigint) language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare v_paid jsonb;
begin
	if public.qorpera_claude_binding_owner(p_prefer_binding) = p_user_id
		and public.qorpera_company_state_routine_serves(p_profile_id, p_prefer_binding, p_user_id) then
		v_paid := public.qorpera_claude_binding_state(p_profile_id, p_prefer_binding);
		if v_paid ->> 'state' in ('ok', 'used_up', 'sign_in') then
			return query select p_prefer_binding, (v_paid ->> 'version')::bigint;
		elsif v_paid ->> 'state' = 'ended' then
			return query select linked.binding_id, linked.version
				from public.qorpera_member_claude_linked_binding(p_profile_id, p_user_id) as linked;
		end if;
		return;
	end if;
	return query
	with followed as (
		select public.qorpera_sponsor_binding_connection(p_prefer_binding) as connection_id
		where public.qorpera_company_state_routine_serves(p_profile_id, p_prefer_binding, p_user_id)
	)
	select binding.id, sponsor.version
	from public.qorpera_execution_sponsor_bindings binding
	join public.qorpera_execution_sponsor_versions sponsor on sponsor.binding_id = binding.id
	join public.qorpera_provider_connections connection on connection.id = sponsor.provider_connection_id
	join public.qorpera_provider_connection_versions connection_version on connection_version.connection_id = connection.id
		and connection_version.version = sponsor.provider_connection_version
	where binding.profile_id = p_profile_id and binding.status = 'active' and sponsor.allow_autonomous
		and connection.profile_id = p_profile_id and connection.status = 'active'
		and public.qorpera_provider_execution_enabled(connection.provider, connection_version.authentication_mode,
			connection_version.native_harness)
		and connection_version.authorization_state = 'active' and connection_version.allow_autonomous
		and not exists (select 1 from public.qorpera_provider_connection_versions later
			where later.connection_id = connection.id and later.version > connection_version.version and not later.allow_autonomous)
		and sponsor.version = (select max(latest.version) from public.qorpera_execution_sponsor_versions latest
			where latest.binding_id = binding.id)
		and public.qorpera_sponsor_serves_requester(p_profile_id, binding.id, sponsor.version, p_user_id)
		and not exists (select 1 from public.qorpera_provider_connection_versions harness
			where harness.connection_id = connection.id and harness.native_harness = 'claude-code')
		and case when exists (select 1 from followed) then connection.id = (select followed.connection_id from followed)
			else connection.owner_user_id = p_user_id end
	order by (binding.id = p_prefer_binding) desc, sponsor.created_at desc, binding.id
	limit 1;
end $$;

create function public.qorpera_member_routine_first_payer(p_profile_id uuid, p_user_id uuid, p_routine_id uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_choice boolean;
begin
	if not public.qorpera_active_bundle_claude_engine() then return false; end if;
	select choice.claude into v_choice from public.qorpera_routine_payer_choices as choice
	where choice.profile_id = p_profile_id and choice.routine_id = p_routine_id and choice.user_id = p_user_id
		and choice.chosen_at > clock_timestamp() - interval '1 day';
	if found then return v_choice; end if;
	if not public.qorpera_member_claude_may_pay(p_profile_id, p_user_id) then return false; end if;
	return exists (select 1 from public.qorpera_member_default_models as chosen where chosen.user_id = p_user_id
			and chosen.conversation_model in ('claude-fable-5-2', 'claude-opus-5-5'))
		or not exists (select 1 from public.qorpera_company_state_routine_payer(p_profile_id, p_user_id, null));
end $$;

create function public.qorpera_routine_claude_saver(p_binding_id uuid, p_user_id uuid, p_actor_kind text, p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(public.qorpera_claude_binding_owner(p_binding_id) = p_user_id and (p_actor_kind = 'member'
		or exists (select 1 from public.qorpera_execution_runs as run where run.id = p_run_id
			and run.requested_by_user_id = p_user_id
			and public.qorpera_claude_binding_owner(run.sponsor_binding_id) = p_user_id)), false)
$$;

create function public.qorpera_routine_claude_unpaid(p_then text)
returns text language sql stable security definer set search_path = '' as $$
	select case when public.qorpera_active_bundle_claude_engine()
		then 'your Claude login cannot pay for this routine right now; sign in to Claude in Settings, then ' || p_then
		else 'Claude can''t pay for routines here right now; choose another login for it in the agent''s Routines, or pause it' end
$$;

create function public.qorpera_routine_claude_save_problem(p_profile_id uuid, p_row public.qorpera_cloud_routines,
	p_version public.qorpera_cloud_routine_versions, p_prev jsonb, p_parse jsonb, p_actor jsonb)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
	c_stop constant text[] := array['status', 'conclusion'];
	v_owner uuid; v_run_owner uuid; v_user uuid := coalesce(p_actor ->> 'userId', p_actor ->> 'requesterUserId')::uuid;
	v_run uuid := (p_actor ->> 'runId')::uuid; v_own boolean;
	v_shared boolean := coalesce((p_actor ->> 'sharedSave')::boolean, false);
	c_shared constant text := 'others have worked on this machine, so it is not clear whose this routine is; save it '
		|| 'with manage_routine, or in the agent''s Routines';
begin
	if p_version.routine_id is null then
		if not (v_shared or p_actor ? 'placementId') or not exists (select 1 from public.qorpera_execution_runs as run
			where run.id = v_run and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
			return null; end if;
	elsif p_actor ->> 'kind' = 'platform' or p_row.profile_id is distinct from p_profile_id then
		return null;
	else
		v_owner := public.qorpera_claude_binding_owner(p_version.sponsor_binding_id);
		select public.qorpera_claude_binding_owner(run.sponsor_binding_id) into v_run_owner
		from public.qorpera_execution_runs as run where run.id = v_run and p_actor ->> 'kind' = 'staff_agent';
		if v_owner is null and v_run_owner is null then return null; end if;
	end if;
	if not v_shared and p_actor ? 'placementId' then
		v_shared := exists (select 1 from public.qorpera_company_machine_commands as command
				where command.machine_id = (p_actor ->> 'machineId')::uuid and command.placement_id = (p_actor ->> 'placementId')::uuid
					and command.requested_by_user_id is distinct from v_user)
			or exists (select 1 from public.qorpera_company_home_sessions as home
				where home.machine_id = (p_actor ->> 'machineId')::uuid and home.placement_id = (p_actor ->> 'placementId')::uuid
					and home.requested_by_user_id is distinct from v_user);
	end if;
	if p_version.routine_id is null then return case when v_shared then c_shared end; end if;
	if not v_shared and public.qorpera_routine_claude_saver(p_version.sponsor_binding_id, v_user, p_actor ->> 'kind', v_run) then
		return null; end if;
	v_own := p_actor ->> 'kind' = 'staff_agent' and public.qorpera_company_state_routine_of_run(v_run) = p_row.id;
	if v_own and not v_shared and p_parse - 'trigger' = p_prev - 'trigger' and p_parse ->> 'status' = 'active'
		and p_parse #>> '{trigger,when}' = 'once' then
		return null; end if;
	if p_parse is not null and p_prev is not null and p_parse - c_stop = p_prev - c_stop
		and (p_parse ->> 'status' in ('paused', 'concluded') or (p_parse = p_prev and ((not v_shared
				and (p_row.folder_retired_at is not null or p_row.status = 'retired'))
			or not public.qorpera_company_state_routine_restarts(p_row, p_prev, p_parse, p_actor ->> 'kind')))) then
		return null; end if;
	return case
		when v_shared then c_shared
		when v_own then 'a member chose another login for this routine while this run worked: set only its next time, or conclude it'
		when v_owner is null then 'this routine is not paid by the Claude login this conversation runs on. It can be paused or '
			|| 'removed from here, or a member can choose its login in the agent''s Routines'
		when v_owner = v_user then 'this routine runs on a Claude login: change it in a conversation on Claude, or in the '
			|| 'agent''s Routines'
		else 'this routine runs on ' || public.qorpera_claude_owner_words(p_profile_id, p_version.sponsor_binding_id)
			|| '. Only they can change it or switch it on; anyone may pause or remove it, or choose their own login for it in the '
			|| 'agent''s Routines' end;
end $$;

select pg_temp.crt_replace('public.qorpera_company_state_routine_rules(uuid,uuid,jsonb,text,jsonb,boolean)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	c_decision constant text[] := array['trigger','title','instructions','effort','reply'];
begin$old$, $new$	c_decision constant text[] := array['trigger','title','instructions','effort','reply'];
	v_user uuid := coalesce(p_actor ->> 'userId', p_actor ->> 'requesterUserId')::uuid; v_claude_owner uuid; v_claude boolean;
begin$new$),
	($old$	if p_actor ->> 'kind' = 'staff_agent' and exists (select 1 from public.qorpera_execution_runs run
		where run.id = (p_actor ->> 'runId')::uuid
			and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
		v_problem := 'a routine cannot be saved from a conversation on Claude yet; ask the member to save it, or to use another model';
	elsif v_owner is null$old$, $new$	v_claude_owner := public.qorpera_claude_binding_owner(v_version.sponsor_binding_id);
	v_claude := v_claude_owner is not null or (v_version.routine_id is null and p_actor ->> 'kind' = 'staff_agent'
		and exists (select 1 from public.qorpera_execution_runs run where run.id = (p_actor ->> 'runId')::uuid
			and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null));
	v_problem := public.qorpera_routine_claude_save_problem(p_profile_id, v_row, v_version, v_prev, p_parse, p_actor);
	if v_problem is not null then
		null;
	elsif v_owner is null$new$),
	($old$			where r.profile_id = p_profile_id and r.client_routine_id = (p_parse ->> 'id')::uuid and r.id <> (p_parse ->> 'id')::uuid) then
$old$, $new$			where r.profile_id = p_profile_id and r.client_routine_id = (p_parse ->> 'id')::uuid and r.id <> (p_parse ->> 'id')::uuid)
		or exists (select 1 from public.qorpera_surface_automations automation where automation.id = (p_parse ->> 'id')::uuid) then
$new$),
	($old$	elsif v_when = 'file-change' and (exists ($old$, $new$	elsif v_claude and v_when = 'file-change' then
		v_problem := 'a Claude login pays only for work its member starts; a file-change routine needs another AI login';
	elsif v_when = 'file-change' and (exists ($new$),
	($old$	elsif v_when = 'event' and (exists ($old$, $new$	elsif v_claude and v_when = 'event' then
		v_problem := 'a Claude login pays only for work its member starts; an event routine needs another AI login';
	elsif v_when = 'event' and (exists ($new$),
	($old$	elsif v_when in ('code-change','app-unhealthy','data-change') and (exists ($old$,
		$new$	elsif v_claude and v_when in ('code-change','app-unhealthy','data-change') then
		v_problem := 'a Claude login pays only for work its member starts; a listener routine needs another AI login';
	elsif v_when in ('code-change','app-unhealthy','data-change') and (exists ($new$),
	($old$		if (p_actor ->> 'kind' = 'member' or (p_actor ->> 'kind' = 'staff_agent' and jsonb_typeof(p_actor -> 'runId') is distinct from 'string'))
			and not exists ($old$, $new$		if v_claude_owner is not null then
			if v_own is distinct from (p_parse ->> 'id')::uuid
				and public.qorpera_routine_claude_saver(v_version.sponsor_binding_id, v_user, p_actor ->> 'kind', (p_actor ->> 'runId')::uuid)
				and not exists (select 1 from public.qorpera_company_state_routine_payer(p_profile_id, v_user, v_version.sponsor_binding_id)) then
				v_problem := public.qorpera_routine_claude_unpaid('save again');
			end if;
		elsif p_actor ->> 'kind' = 'member' and v_version.routine_id is null and v_trigger ->> 'kind' in ('schedule', 'once')
			and public.qorpera_member_routine_first_payer(p_profile_id, v_user, (p_parse ->> 'id')::uuid) then
			if not exists (select 1 from public.qorpera_member_claude_linked_binding(p_profile_id, v_user)) then
				v_problem := case when exists (select 1 from public.qorpera_claude_logins as login
						where login.owner_user_id = v_user and login.in_use and login.status = 'active')
					then 'this routine would run on your Claude login, which has not been used in this company yet; save it in the '
						|| 'agent''s Routines, where you choose the login that pays'
					else 'this routine would run on your Claude login, which needs a new sign-in; sign in to Claude in Settings, then '
						|| 'save again, or choose another login in the agent''s Routines' end;
			end if;
		elsif p_actor ->> 'kind' = 'member' and v_version.routine_id is not null
			and public.qorpera_member_claude_may_pay(p_profile_id, v_user)
			and not public.qorpera_company_state_routine_serves(p_profile_id, v_version.sponsor_binding_id, v_user)
			and not exists (select 1 from public.qorpera_company_state_routine_payer(p_profile_id, v_user, v_version.sponsor_binding_id)) then
			v_problem := 'this routine runs on another member''s AI login; choose your Claude login for it in the agent''s Routines, '
				|| 'then save again';
		elsif (p_actor ->> 'kind' = 'member' or (p_actor ->> 'kind' = 'staff_agent' and jsonb_typeof(p_actor -> 'runId') is distinct from 'string'))
			and not exists ($new$)) as sides(old, new);

select pg_temp.crt_arguments('public.qorpera_company_state_routine_saver_pays(public.qorpera_folder_commits,uuid,public.qorpera_cloud_routine_versions)'::regprocedure,
	'p_current qorpera_cloud_routine_versions, OUT', 'p_current qorpera_cloud_routine_versions, p_routine_id uuid DEFAULT NULL::uuid, p_clock boolean DEFAULT false, OUT');
select pg_temp.crt_replace('public.qorpera_company_state_routine_saver_pays(public.qorpera_folder_commits,uuid,public.qorpera_cloud_routine_versions,uuid,boolean)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	user_id := p_commit.requester_id;
$old$, $new$	user_id := p_commit.requester_id;
	if p_commit.run_id is not null and p_commit.sponsor_binding_id is null then
		select run.sponsor_binding_id, run.sponsor_version into p_commit.sponsor_binding_id, p_commit.sponsor_version
		from public.qorpera_execution_runs as run where run.id = p_commit.run_id
			and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null;
	end if;
	if p_current.routine_id is not null and (case when public.qorpera_binding_claude_login(p_current.sponsor_binding_id) is null
		then p_commit.run_id is not null and public.qorpera_binding_claude_login(p_commit.sponsor_binding_id) is not null
		else not public.qorpera_routine_claude_saver(p_current.sponsor_binding_id, p_commit.requester_id, p_commit.actor_kind,
			p_commit.run_id) end) then
		binding_id := p_current.sponsor_binding_id; version := p_current.sponsor_version; user_id := p_current.created_by_user_id;
		paid := coalesce(public.qorpera_company_state_routine_of_run(p_commit.run_id) = p_current.routine_id, false)
			and public.qorpera_company_state_routine_paid(p_current);
		return;
	end if;
	if p_current.routine_id is null and p_commit.actor_kind = 'member' and p_clock
		and public.qorpera_member_routine_first_payer(p_profile_id, p_commit.requester_id, p_routine_id) then
		select linked.binding_id, linked.version into binding_id, version
		from public.qorpera_member_claude_linked_binding(p_profile_id, p_commit.requester_id) as linked;
		paid := binding_id is not null;
		return;
	end if;
$new$),
	($old$		where b.profile_id = p_profile_id and c.owner_user_id = p_commit.requester_id
$old$, $new$		where b.profile_id = p_profile_id and c.owner_user_id = p_commit.requester_id
			and public.qorpera_connection_claude_login(c.id) is null
$new$)) as sides(old, new);
select pg_temp.crt_replace('public.qorpera_company_state_index_routine(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure,
	'public.qorpera_company_state_routine_saver_pays(v_commit, p_profile_id, v_current)',
	$new$public.qorpera_company_state_routine_saver_pays(v_commit, p_profile_id, v_current, v_id,
			v_trigger ->> 'kind' in ('schedule', 'once'))$new$);

select pg_temp.crt_replace('public.qorpera_folder_structured_decide(uuid,jsonb,uuid,integer,jsonb,text,text)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_p16 jsonb := '{}'::jsonb; v_e1_hooks text[] := '{}';
$old$, $new$	v_p16 jsonb := '{}'::jsonb; v_e1_hooks text[] := '{}'; v_claude_problem text;
$new$),
	($old$				if p_actor ->> 'kind' = 'staff_agent' and exists (select 1 from public.qorpera_execution_runs run
					where run.id = (p_actor ->> 'runId')::uuid
						and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null) then
					return jsonb_build_object('ok', false, 'reason', 'structured_rule', 'problems', jsonb_build_array(
						public.qorpera_company_state_problem('value', null, null,
							'a routine cannot be moved from a conversation on Claude yet; ask the member to move it'))); end if;
$old$, $new$				select coalesce(public.qorpera_routine_claude_save_problem(v_profile, moved, cv, null, null, p_actor),
					case when p_actor ->> 'kind' <> 'platform' and public.qorpera_binding_claude_login(cv.sponsor_binding_id) is not null
						and not exists (select 1 from public.qorpera_company_state_routine_payer(v_profile,
							coalesce(p_actor ->> 'userId', p_actor ->> 'requesterUserId')::uuid, cv.sponsor_binding_id))
						then public.qorpera_routine_claude_unpaid('move it again') end)
				into v_claude_problem
				from public.qorpera_cloud_routines as moved
				join public.qorpera_cloud_routine_versions as cv on cv.routine_id = moved.id and cv.version = moved.current_version
				where moved.id = v_carried.id and cv.staff_agent_id <> v_dest_owner;
				if v_claude_problem is not null then
					return jsonb_build_object('ok', false, 'reason', 'structured_rule', 'problems', jsonb_build_array(
						public.qorpera_company_state_problem('value', null, null, v_claude_problem))); end if;
$new$)) as sides(old, new);
select pg_temp.crt_replace('public.qorpera_folder_commit(uuid,jsonb,text,jsonb,uuid,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_starter_auth jsonb; v_unit_credits text[]; v_credit_no integer;
$old$, $new$	v_starter_auth jsonb; v_unit_credits text[]; v_credit_no integer; v_unit_actor jsonb;
$new$),
	($old$			v_dec := public.qorpera_folder_structured_decide(p_environment_id, v_hook_actor, v_commit_id, v_no, v_unit, v_eff_path, v_eff_to);
$old$, $new$			v_unit_actor := v_hook_actor;
			if v_view.kind = 'test_machine' and (v_op = 'move' or v_unit -> 'structured' @> '[{"kind":"routine"}]') then
				v_unit_actor := v_hook_actor || jsonb_build_object('machineId', v_view.company_machine_id,
					'placementId', v_view.placement_id);
				if v_credits_unit is null then
					null;
				elsif cardinality(v_unit_credits) = 0 then
					if v_starter_auth ->> 'requesterUserId' is distinct from v_hook_actor ->> 'requesterUserId'
						or v_starter_auth ->> 'runId' is distinct from v_hook_actor ->> 'runId' then
						v_unit_actor := v_unit_actor || '{"sharedSave":true}'; end if;
				elsif exists (select 1 from unnest(v_unit_credits) as credited(id)
					where v_credits -> credited.id ->> 'requesterUserId' is distinct from v_hook_actor ->> 'requesterUserId'
						or v_credits -> credited.id ->> 'runId' is distinct from v_hook_actor ->> 'runId') then
					v_unit_actor := v_unit_actor || '{"sharedSave":true}';
				end if;
			end if;
			v_dec := public.qorpera_folder_structured_decide(p_environment_id, v_unit_actor, v_commit_id, v_no, v_unit, v_eff_path, v_eff_to);
$new$)) as sides(old, new);
select pg_temp.crt_replace(fn.oid::regprocedure, $old$						v_pay.binding_id, v_pay.version), v_pay.user_id)
				returning created_at into v_created;
$old$, $new$						v_pay.binding_id, v_pay.version), v_pay.user_id)
				returning created_at into v_created;
				perform public.qorpera_record_routine_payer_change(v_routine.id, v_next, v_moved.sponsor_binding_id,
					v_moved.sponsor_version, v_pay.binding_id, v_pay.version, v_pay.user_id, 'save');
$new$) from pg_proc as fn where fn.pronamespace = 'public'::regnamespace and fn.proname = 'qorpera_folder_structured_apply';

create or replace function public.qorpera_agent_routine_sponsor(p_run public.qorpera_execution_runs)
returns table(binding_id uuid, version bigint, owner_user_id uuid) language sql stable security definer set search_path = '' as $$
	(select p_run.sponsor_binding_id, (paid.state ->> 'version')::bigint, p_run.requested_by_user_id
	from (select public.qorpera_claude_binding_state(p_run.profile_id, p_run.sponsor_binding_id) as state
		where public.qorpera_claude_binding_owner(p_run.sponsor_binding_id) = p_run.requested_by_user_id) as paid
	where paid.state ->> 'state' in ('ok', 'used_up', 'sign_in'))
	union all
	(select binding.id, sponsor.version, connection.owner_user_id
	from public.qorpera_execution_sponsor_bindings binding
	join public.qorpera_execution_sponsor_versions sponsor on sponsor.binding_id = binding.id
	join public.qorpera_provider_connections connection on connection.id = sponsor.provider_connection_id
	join public.qorpera_provider_connection_versions connection_version on connection_version.connection_id = connection.id
		and connection_version.version = sponsor.provider_connection_version
	where binding.profile_id = p_run.profile_id and binding.status = 'active' and sponsor.allow_autonomous
		and connection.profile_id = p_run.profile_id and connection.status = 'active'
		and public.qorpera_provider_execution_enabled(connection.provider, connection_version.authentication_mode,
			connection_version.native_harness)
		and public.qorpera_provider_autonomous_authority(connection.id, sponsor.provider_connection_version)
		and sponsor.version = (select max(latest.version) from public.qorpera_execution_sponsor_versions latest
			where latest.binding_id = binding.id)
		and public.qorpera_sponsor_serves_requester(p_run.profile_id, binding.id, sponsor.version, p_run.requested_by_user_id)
		and not exists (select 1 from public.qorpera_provider_connection_versions harness
			where harness.connection_id = connection.id and harness.native_harness = 'claude-code')
		and connection.id = public.qorpera_sponsor_binding_connection(p_run.sponsor_binding_id)
	order by (binding.id = p_run.sponsor_binding_id) desc, sponsor.created_at desc, binding.id
	limit 1)
$$;

create function public.qorpera_member_routine_payer(p_profile_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_user uuid := auth.uid(); v_login public.qorpera_claude_logins%rowtype; v_binding uuid; v_paid jsonb;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or not exists (select 1
		from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = v_user) then
		raise exception 'Company membership required' using errcode = '42501';
	end if;
	if public.qorpera_member_claude_may_pay(p_profile_id, v_user) then
		select login.* into v_login from public.qorpera_claude_logins as login
		where login.owner_user_id = v_user and login.in_use and login.status in ('active', 'needs_sign_in');
		v_binding := (public.qorpera_member_claude_selection(p_profile_id, v_user) ->> 'sponsorBindingId')::uuid;
		v_paid := case when v_binding is not null then public.qorpera_claude_binding_state(p_profile_id, v_binding)
			when v_login.status = 'needs_sign_in' then '{"state":"sign_in","resetsAt":null}'::jsonb end;
	end if;
	return jsonb_build_object('schema', 'qorpera.member-routine-payer/v1', 'claude', case when v_paid is not null then
		jsonb_build_object('available', v_paid ->> 'state' = 'ok',
			'first', public.qorpera_member_routine_first_payer(p_profile_id, v_user, null), 'state', v_paid -> 'state',
			'email', v_login.provider_account_email, 'resetsAt', v_paid -> 'resetsAt') end);
end $$;

create function public.qorpera_choose_routine_payer(p_profile_id uuid, p_routine_id uuid, p_claude boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_user uuid := auth.uid();
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or not exists (select 1
		from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = v_user
			and member.role in ('owner', 'admin', 'contributor')) then
		raise exception 'Editor membership required' using errcode = '42501';
	end if;
	if p_routine_id is null or p_claude is null or exists (select 1 from public.qorpera_cloud_routines as routine
		where routine.id = p_routine_id) then
		raise exception 'The login is chosen before a new routine is saved' using errcode = '22023';
	end if;
	if p_claude and public.qorpera_member_claude_selection(p_profile_id, v_user) ->> 'sponsorBindingId' is null then
		perform public.qorpera_refuse_claude_unavailable();
	end if;
	delete from public.qorpera_routine_payer_choices where user_id = v_user and chosen_at < clock_timestamp() - interval '1 day';
	insert into public.qorpera_routine_payer_choices as choice (profile_id, routine_id, user_id, claude)
	values (p_profile_id, p_routine_id, v_user, p_claude)
	on conflict (profile_id, routine_id, user_id) do update set claude = excluded.claude, chosen_at = excluded.chosen_at;
	return public.qorpera_member_routine_payer(p_profile_id);
end $$;

select pg_temp.crt_arguments('public.qorpera_set_routine_login(uuid,uuid)'::regprocedure, 'p_connection_id uuid)',
	'p_connection_id uuid DEFAULT NULL::uuid, p_claude boolean DEFAULT false)');
select pg_temp.crt_replace('public.qorpera_set_routine_login(uuid,uuid,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_created timestamptz; v_trigger jsonb; v_waits text;
$old$, $new$	v_created timestamptz; v_trigger jsonb; v_waits text; v_claude uuid;
$new$),
	($old$or p_routine_id is null or p_connection_id is null then$old$,
	$new$or p_routine_id is null
		or (p_connection_id is null) <> coalesce(p_claude, false) then$new$),
	($old$	select * into v_connection from public.qorpera_provider_connections
	where id = p_connection_id and$old$, $new$	if p_claude then
		v_claude := (public.qorpera_member_claude_selection(v_routine.profile_id, v_user) ->> 'sponsorBindingId')::uuid;
		if v_claude is null then perform public.qorpera_refuse_claude_unavailable(); end if;
		p_connection_id := public.qorpera_sponsor_binding_connection(v_claude);
	end if;
	select * into v_connection from public.qorpera_provider_connections
	where id = p_connection_id and$new$),
	($old$	select * into v_pay from public.qorpera_company_state_routine_payer(v_routine.profile_id, v_requester, v_binding);
	if v_pay.binding_id is null or$old$, $new$	v_binding := coalesce(v_claude, v_binding);
	select * into v_pay from public.qorpera_company_state_routine_payer(v_routine.profile_id, v_requester, v_binding);
	if v_pay.binding_id is null or (v_claude is null and public.qorpera_binding_claude_login(v_pay.binding_id) is not null) or$new$),
	($old$	v_waits := public.qorpera_company_state_routine_waits(p_connection_id);
$old$, $new$	if v_claude is not null and exists (select 1 from jsonb_array_elements(v_current.triggers) as trigger(value)
		where coalesce(trigger.value ->> 'kind', '') not in ('schedule', 'once')) then
		raise exception 'A Claude login cannot pay for a listener' using errcode = '42501'; end if;
	v_waits := public.qorpera_company_state_routine_waits(p_connection_id);
$new$),
	($old$		v_next := v_routine.current_version + 1;
		insert into public.qorpera_cloud_routine_versions
$old$, $new$		v_next := v_routine.current_version + 1;
		perform set_config('qorpera.routine_login_pick', v_routine.id::text, true);
		insert into public.qorpera_cloud_routine_versions
$new$),
	($old$		returning created_at into v_created;
$old$, $new$		returning created_at into v_created;
		perform set_config('qorpera.routine_login_pick', '', true);
$new$)) as sides(old, new);

create function public.qorpera_routine_version_claude_payer_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_owner uuid := public.qorpera_claude_binding_owner(new.sponsor_binding_id); v_was uuid; v_client uuid; v_stored uuid;
	v_path text;
begin
	if new.version = 1 then
		delete from public.qorpera_routine_payer_choices where profile_id = new.profile_id and routine_id = new.routine_id;
	end if;
	if v_owner is not null and (v_owner <> new.created_by_user_id or exists (select 1
		from jsonb_array_elements(new.triggers) as trigger(value)
		where coalesce(trigger.value ->> 'kind', '') not in ('schedule', 'once'))) then
		raise exception 'A Claude login pays only for its owner''s routines on a clock' using errcode = '42501';
	end if;
	select routine.client_routine_id, public.qorpera_claude_binding_owner(current.sponsor_binding_id), routine.folder_path
	into v_client, v_was, v_path
	from public.qorpera_cloud_routines as routine
	left join public.qorpera_cloud_routine_versions as current on current.routine_id = routine.id
		and current.version = routine.current_version
	where routine.id = new.routine_id;
	select automation.claude_binding_id into v_stored from public.qorpera_surface_automations as automation
	where automation.id = v_client;
	if found then
		if (v_owner is not null or v_stored is not null)
			and (new.sponsor_binding_id is distinct from v_stored or v_path is not null) then
			raise exception 'An automation runs on the login it stores' using errcode = '42501';
		end if;
	elsif v_was is not null and v_was is distinct from v_owner
		and coalesce(current_setting('qorpera.routine_login_pick', true), '') <> new.routine_id::text then
		raise exception 'A routine on a Claude login stays on it' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger qorpera_cloud_routine_version_claude_payer before insert on public.qorpera_cloud_routine_versions
	for each row execute function public.qorpera_routine_version_claude_payer_guard();

select pg_temp.crt_replace(fn.oid::regprocedure, $old$	v_reviewers := array(
$old$, $new$	if public.qorpera_binding_claude_login(p_sponsor_binding_id) is not null
		or exists (select 1 from public.qorpera_surface_automations as automation where automation.id = p_client_routine_id) then
		raise exception 'cloud routine execution authority is unavailable' using errcode = '42501';
	end if;
	v_reviewers := array(
$new$) from pg_proc as fn where fn.pronamespace = 'public'::regnamespace and fn.proname = 'qorpera_upsert_cloud_routine';

create function public.qorpera_routine_claude_json(p_profile_id uuid, p_binding_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select told.claude || case when (told.claude ->> 'own')::boolean then jsonb_build_object('email',
		(select login.provider_account_email from public.qorpera_claude_logins as login
			where login.id = public.qorpera_binding_claude_login(p_binding_id))) else '{}'::jsonb end
	from (select public.qorpera_claude_binding_json(p_profile_id, p_binding_id) as claude) as told
$$;

select pg_temp.crt_replace('public.qorpera_get_routine_payer(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_waits text;
begin$old$, $new$	v_waits text; v_claude jsonb;
begin$new$),
	($old$	return jsonb_build_object('schema', 'qorpera.routine-payer/v1',$old$,
	$new$	if public.qorpera_binding_claude_login(v_current.sponsor_binding_id) is not null then
		v_claude := public.qorpera_routine_claude_json(v_routine.profile_id, v_current.sponsor_binding_id);
		v_waits := case v_claude ->> 'state' when 'ok' then v_waits when 'used_up' then 'usage_limit' when 'sign_in' then 'sign_in'
			else 'login' end;
	end if;
	return jsonb_build_object('schema', 'qorpera.routine-payer/v1',$new$),
	($old$		'changeReason', v_change.reason);
$old$, $new$		'changeReason', v_change.reason)
		|| case when v_claude is null then '{}'::jsonb else jsonb_build_object('claude', v_claude) end;
$new$)) as sides(old, new);
select pg_temp.crt_replace('public.qorpera_list_cloud_routines(uuid)'::regprocedure, $old$			'concluded_at', routine.concluded_at
		) order by$old$, $new$			'concluded_at', routine.concluded_at
		) || case when public.qorpera_binding_claude_login(version.sponsor_binding_id) is null then '{}'::jsonb
			else jsonb_build_object('claude', public.qorpera_routine_claude_json(routine.profile_id, version.sponsor_binding_id)) end
		order by$new$);
select pg_temp.crt_replace('public.qorpera_company_state_routine_waits(uuid)'::regprocedure, $old$		when public.qorpera_native_account_remaining($old$,
	$new$		when exists (select 1 from public.qorpera_claude_login_links as link
			join public.qorpera_claude_logins as login on login.id = link.login_id
			where link.connection_id = version.connection_id and login.status = 'needs_sign_in') then 'sign_in'
		when public.qorpera_native_account_remaining($new$);

select pg_temp.crt_arguments('public.qorpera_agent_routine_view(public.qorpera_cloud_routines)'::regprocedure,
	'p_routine qorpera_cloud_routines)', 'p_routine qorpera_cloud_routines, p_reader_user_id uuid DEFAULT NULL::uuid)');
select pg_temp.crt_replace('public.qorpera_agent_routine_view(public.qorpera_cloud_routines,uuid)'::regprocedure,
	$old$		'concludedAt', p_routine.concluded_at)
$old$, $new$		'concludedAt', p_routine.concluded_at)
		|| case when public.qorpera_binding_claude_login(version.sponsor_binding_id) is null then '{}'::jsonb
			else jsonb_build_object('claude', jsonb_build_object('own', coalesce(p_reader_user_id
					= public.qorpera_claude_binding_owner(version.sponsor_binding_id), false),
				'state', public.qorpera_claude_binding_state(version.profile_id, version.sponsor_binding_id) -> 'state')) end
$new$);
select pg_temp.crt_replace('public.qorpera_folder_agent_routines(uuid,jsonb,jsonb)'::regprocedure,
	$old$public.qorpera_agent_routine_view(routine) - 'intent'$old$,
	$new$public.qorpera_agent_routine_view(routine, (v_auth ->> 'requesterUserId')::uuid) - 'intent'$new$);

select pg_temp.crt_replace('public.qorpera_routine_follow_up(public.qorpera_cloud_routines,jsonb)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_step integer; v_wait interval; v_since timestamptz; v_changed timestamptz; v_todos jsonb; v_now time;
$old$, $new$	v_step integer; v_wait interval; v_since timestamptz; v_changed timestamptz; v_todos jsonb; v_now time; v_claude uuid;
$new$),
	($old$	v_since := coalesce((select run.created_at$old$, $new$	select public.qorpera_claude_binding_owner(version.sponsor_binding_id) into v_claude
	from public.qorpera_cloud_routine_versions as version
	where version.routine_id = p_routine.id and version.version = p_routine.current_version;
	v_since := coalesce((select run.created_at$new$),
	($old$			and not exists (select 1 from public.qorpera_folder_commits as c where c.id = t.folder_commit_id
$old$, $new$			and (v_claude is null or exists (select 1 from public.qorpera_folder_commits as own where own.id = t.folder_commit_id
				and own.requester_id = v_claude))
			and not exists (select 1 from public.qorpera_folder_commits as c where c.id = t.folder_commit_id
$new$)) as sides(old, new);

select pg_temp.crt_replace('public.qorpera_claude_worker_member_problem(uuid,uuid)'::regprocedure,
	$old$				where wake.run_id = v_run.id and root.wake_kind <> 'routine')) then
$old$, $new$				where wake.run_id = v_run.id and root.wake_kind <> 'routine')
			and not (coalesce(public.qorpera_claude_binding_owner(v_run.sponsor_binding_id) = v_member, false)
				and not public.qorpera_run_follows_listener(v_run.id))) then
$new$);

drop function pg_temp.crt_replace(regprocedure, text, text);
drop function pg_temp.crt_arguments(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_member_claude_linked_binding(uuid,uuid)',
		'public.qorpera_member_claude_may_pay(uuid,uuid)',
		'public.qorpera_member_routine_first_payer(uuid,uuid,uuid)',
		'public.qorpera_routine_claude_saver(uuid,uuid,text,uuid)',
		'public.qorpera_routine_claude_unpaid(text)',
		'public.qorpera_routine_claude_save_problem(uuid,public.qorpera_cloud_routines,public.qorpera_cloud_routine_versions,jsonb,jsonb,jsonb)',
		'public.qorpera_routine_version_claude_payer_guard()',
		'public.qorpera_routine_claude_json(uuid,uuid)',
		'public.qorpera_member_routine_payer(uuid)',
		'public.qorpera_choose_routine_payer(uuid,uuid,boolean)'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
grant execute on function public.qorpera_member_routine_payer(uuid) to authenticated;
grant execute on function public.qorpera_choose_routine_payer(uuid, uuid, boolean) to authenticated;
