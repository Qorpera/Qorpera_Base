set local lock_timeout = '3s';

alter table public.qorpera_surface_automations drop constraint qorpera_surface_automations_claude_target;
create index qorpera_cloud_routine_versions_sponsor on public.qorpera_cloud_routine_versions(sponsor_binding_id);
create index qorpera_member_notifications_open_claude on public.qorpera_member_notifications(profile_id, dedupe_key)
	where kind = 'routine_needs_model_account' and acknowledged_at is null and subject ? 'claude';

create function pg_temp.crr_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then raise exception '20260930995000 anchor found % time(s) in %', v_found, p_target; end if;
	execute replace(v_definition, p_old, p_new);
end $$;

create function public.qorpera_tell_claude_owner(p_profile_id uuid, p_user_id uuid, p_key text, p_subject jsonb,
	p_since timestamptz default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if p_user_id is null or (p_since is not null and exists (select 1 from public.qorpera_member_notifications as told
		where told.profile_id = p_profile_id and told.user_id = p_user_id and told.kind = 'routine_needs_model_account'
			and told.dedupe_key = p_key and told.created_at >= p_since
			and told.subject ->> 'claude' = p_subject ->> 'claude' and not told.subject ? 'closed')) then
		return;
	end if;
	insert into public.qorpera_member_notifications as notice (profile_id, user_id, kind, subject, dedupe_key)
	values (p_profile_id, p_user_id, 'routine_needs_model_account', jsonb_strip_nulls(p_subject), p_key)
	on conflict (profile_id, user_id, kind, dedupe_key) where acknowledged_at is null
	do update set subject = excluded.subject, created_at = clock_timestamp()
	where (notice.subject ->> 'claude', notice.subject -> 'over')
		is distinct from (excluded.subject ->> 'claude', excluded.subject -> 'over') or notice.created_at < p_since;
end $$;

create function public.qorpera_clear_claude_notice(p_profile_id uuid, p_key text)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp(),
		subject = subject || '{"closed":true}'
	where profile_id = p_profile_id and dedupe_key = p_key and kind = 'routine_needs_model_account' and acknowledged_at is null
		and subject ? 'claude'
$$;

create function public.qorpera_claude_sign_in_missing(p_profile_id uuid, p_binding_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select login.owner_user_id from (select public.qorpera_claude_binding_state(p_profile_id, p_binding_id) as state) as paid
	join public.qorpera_claude_logins as login on login.id = (paid.state ->> 'login')::uuid and login.status = 'needs_sign_in'
	where paid.state ->> 'state' in ('sign_in', 'off')
$$;
create function public.qorpera_routine_run_waits(p_routine_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_wake_occurrences as wake where wake.routine_id = p_routine_id
		and (wake.status = 'queued' or (wake.status = 'materialized' and public.qorpera_wake_run_live(wake.run_id))))
$$;

create function public.qorpera_close_claude_notices()
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_member_notifications as closed set acknowledged_at = clock_timestamp(),
		subject = closed.subject || '{"closed":true}'
	where closed.id in (
		select notice.id from public.qorpera_member_notifications as notice
		left join public.qorpera_cloud_routines as routine on routine.id = (notice.subject ->> 'routineId')::uuid
		left join public.qorpera_cloud_routine_versions as version on version.routine_id = routine.id
			and version.version = routine.current_version
		left join public.qorpera_surface_automations as automation on automation.id = (notice.subject ->> 'automationId')::uuid
		where notice.kind = 'routine_needs_model_account' and notice.acknowledged_at is null and notice.subject ? 'claude'
			and case notice.subject ->> 'claude'
				when 'off' then notice.subject ? 'automationId' and public.qorpera_active_bundle_claude_engine()
				when 'sign_in' then public.qorpera_claude_sign_in_missing(notice.profile_id,
						coalesce(version.sponsor_binding_id, automation.claude_binding_id)) is null
					and (exists (select 1 from public.qorpera_claude_logins as login where login.status = 'active' and login.id =
							public.qorpera_binding_claude_login(coalesce(version.sponsor_binding_id, automation.claude_binding_id)))
						or not coalesce(automation.enabled, routine.status = 'active'
							or (routine.status = 'expired' and public.qorpera_routine_run_waits(routine.id)), false)
						or (automation.id is not null and public.qorpera_member_claude_may_pay(automation.profile_id, automation.owner_user_id)
							and exists (select 1 from public.qorpera_claude_logins as login
								where login.owner_user_id = automation.owner_user_id and login.in_use and login.status = 'active')))
				else false end
		limit 500 for update of notice skip locked)
$$;
create function public.qorpera_keep_claude_notice(p_profile_id uuid, p_key text, p_binding_id uuid, p_title text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_missing uuid := public.qorpera_claude_sign_in_missing(p_profile_id, p_binding_id);
begin
	update public.qorpera_member_notifications as notice
	set acknowledged_at = case when keeps.it then null else clock_timestamp() end,
		subject = notice.subject || case when keeps.it then jsonb_build_object('title', p_title) else '{"closed":true}' end
	from (select open.id, coalesce(open.user_id = v_missing and open.subject ->> 'claude' = 'sign_in', false) as it
		from public.qorpera_member_notifications as open
		where open.profile_id = p_profile_id and open.dedupe_key = p_key and open.kind = 'routine_needs_model_account'
			and open.acknowledged_at is null and open.subject ? 'claude') as keeps
	where notice.id = keeps.id and notice.acknowledged_at is null;
end $$;

create or replace function public.qorpera_reconcile_runner_orchestrator(p_orchestrator_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb := public.qorpera_reconcile_runner_orchestrator_without_sponsored_turns(p_orchestrator_id);
begin
	-- WHY: this pass serves every company, so a fault in these two steps must not undo it.
	begin
		perform public.qorpera_close_claude_notices();
	exception when others then
		raise warning 'qorpera_close_claude_notices: % (%)', sqlerrm, sqlstate;
	end;
	begin
		perform public.qorpera_end_left_runs();
	exception when others then
		raise warning 'qorpera_end_left_runs: % (%)', sqlerrm, sqlstate;
	end;
	return v_result;
end $$;

create function public.qorpera_routine_claude_stops(p_routine public.qorpera_cloud_routines,
	p_version public.qorpera_cloud_routine_versions)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_paid jsonb; v_state text; v_login public.qorpera_claude_logins%rowtype; v_subject jsonb;
begin
	if p_routine.folder_path is null or public.qorpera_binding_claude_login(p_version.sponsor_binding_id) is null then
		return false; end if;
	v_paid := public.qorpera_claude_binding_state(p_routine.profile_id, p_version.sponsor_binding_id);
	v_state := v_paid ->> 'state';
	select login.* into v_login from public.qorpera_claude_logins as login where login.id = (v_paid ->> 'login')::uuid;
	v_subject := jsonb_build_object('routineId', p_routine.id, 'staffAgentId', p_version.staff_agent_id,
		'title', p_version.title);
	if v_state = 'ended' or (v_state = 'off' and not exists (select 1 from public.qorpera_wake_occurrences as wake
		where wake.routine_id = p_routine.id and wake.status = 'materialized' and public.qorpera_wake_run_live(wake.run_id))) then
		update public.qorpera_cloud_routines set status = 'paused', pause_reason = 'needs_model_account',
			updated_at = statement_timestamp()
		where id = p_routine.id;
		perform public.qorpera_tell_claude_owner(p_routine.profile_id, public.qorpera_claude_binding_owner(p_version.sponsor_binding_id),
			'routine:' || p_routine.id::text, v_subject || jsonb_build_object('claude', v_state));
		return true;
	end if;
	if v_state = 'sign_in' and v_login.status = 'needs_sign_in' then
		perform public.qorpera_tell_claude_owner(p_routine.profile_id, v_login.owner_user_id, 'routine:' || p_routine.id::text,
			v_subject || jsonb_build_object('claude', 'sign_in'), v_login.needs_sign_in_at);
	end if;
	return false;
end $$;

select pg_temp.crr_replace('public.qorpera_folder_restore_dynamic_routine_run(uuid,bigint)'::regprocedure,
	$old$	-- The legacy tick's checks (qorpera_ensure_dynamic_routine_run), in its order.
$old$, $new$	if v_routine.status = 'active' and v_routine.current_version = p_expected_version
		and public.qorpera_routine_claude_stops(v_routine, v_version) then
		return jsonb_build_object('status', 'suspended'); end if;
	-- The legacy tick's checks (qorpera_ensure_dynamic_routine_run), in its order.
$new$);
select pg_temp.crr_replace('public.qorpera_folder_dynamic_routines_due(uuid,integer)'::regprocedure,
	$old$			and public.qorpera_routine_follow_up(routine, version.triggers -> 0) is not null
$old$, $new$			and public.qorpera_routine_follow_up(routine, version.triggers -> 0) is not null
		union
		select routine.id, routine.current_version from public.qorpera_claude_login_links as link
		join public.qorpera_claude_logins as login on login.id = link.login_id
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
		join public.qorpera_provider_connections as connection on connection.id = link.connection_id
		join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		join public.qorpera_cloud_routine_versions as version on version.sponsor_binding_id = sponsor.binding_id
		join public.qorpera_cloud_routines as routine on routine.id = version.routine_id
			and routine.current_version = version.version
		join public.qorpera_profile_staff as staff on staff.profile_id = routine.profile_id
			and staff.staff_agent_id = version.staff_agent_id and staff.employment_status = 'active'
			and staff.folder_retired_at is null
		where routine.status = 'active' and routine.folder_path is not null and routine.folder_retired_at is null
			and (p_after_routine_id is null or routine.id > p_after_routine_id)
			and (not public.qorpera_active_bundle_claude_engine()
				or connection.status <> 'active' or binding.status <> 'active' or not sponsor.allow_autonomous
				or not public.qorpera_claude_payer_stands(link.connection_id, link.profile_id, link.owner_user_id))
			and public.qorpera_company_is_folder_v2(routine.profile_id)
			and not public.qorpera_company_execution_paused(routine.profile_id)
			and case public.qorpera_claude_binding_state(routine.profile_id, version.sponsor_binding_id) ->> 'state'
				when 'ended' then true
				when 'off' then not exists (select 1 from public.qorpera_wake_occurrences as wake
					where wake.routine_id = routine.id and wake.status = 'materialized'
						and public.qorpera_wake_run_live(wake.run_id))
				when 'sign_in' then login.status = 'needs_sign_in' and not exists (
					select 1 from public.qorpera_member_notifications as told
					where told.profile_id = routine.profile_id and told.user_id = link.owner_user_id
						and told.kind = 'routine_needs_model_account' and told.dedupe_key = 'routine:' || routine.id::text
						and told.created_at >= login.needs_sign_in_at and told.subject ->> 'claude' = 'sign_in'
						and not told.subject ? 'closed')
				else false end
$new$);

create function public.qorpera_routine_wake_claude_notice()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_routine public.qorpera_cloud_routines%rowtype; v_state text;
begin
	if public.qorpera_binding_claude_login(new.sponsor_binding_id) is null then return null; end if;
	select * into v_routine from public.qorpera_cloud_routines where id = new.routine_id;
	if new.status = 'materialized' then
		perform public.qorpera_clear_claude_notice(new.profile_id, case when v_routine.folder_path is null
			then 'automation:' || v_routine.client_routine_id::text else 'routine:' || v_routine.id::text end);
	elsif v_routine.status = 'expired' and v_routine.folder_path is not null then
		v_state := case when new.blocked_reason like 'Nobody signed in to this Claude login again%' then 'ended'
			else public.qorpera_claude_binding_state(new.profile_id, new.sponsor_binding_id) ->> 'state' end;
		if v_state in ('ended', 'off') then
			perform public.qorpera_tell_claude_owner(new.profile_id, public.qorpera_claude_binding_owner(new.sponsor_binding_id),
				'routine:' || v_routine.id::text, jsonb_build_object('routineId', v_routine.id, 'staffAgentId', new.staff_agent_id,
					'title', (select version.title from public.qorpera_cloud_routine_versions as version
						where version.routine_id = new.routine_id and version.version = new.routine_version), 'claude', v_state, 'over', true));
		end if;
	end if;
	return null;
end $$;
create trigger qorpera_wake_routine_claude_notice after update of status on public.qorpera_wake_occurrences
	for each row when (new.wake_kind = 'routine' and old.status in ('queued', 'materialized')
		and old.status <> new.status and new.status in ('materialized', 'cancelled', 'failed'))
	execute function public.qorpera_routine_wake_claude_notice();

create function public.qorpera_routine_claude_notice_done()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.status = 'expired' and new.current_version = old.current_version and public.qorpera_routine_run_waits(new.id) then
		return null; end if;
	if new.status in ('active', 'paused') then
		perform public.qorpera_keep_claude_notice(new.profile_id, 'routine:' || new.id::text, version.sponsor_binding_id, version.title)
		from public.qorpera_cloud_routine_versions as version
		where version.routine_id = new.id and version.version = new.current_version;
		return null;
	end if;
	perform public.qorpera_clear_claude_notice(new.profile_id, 'routine:' || new.id::text);
	return null;
end $$;
create trigger qorpera_cloud_routine_claude_notice after update of status, current_version on public.qorpera_cloud_routines
	for each row when (old.current_version <> new.current_version
		or (old.status <> new.status and new.status in ('active', 'retired', 'concluded', 'expired')))
	execute function public.qorpera_routine_claude_notice_done();
create function public.qorpera_surface_automation_claude_notice_done()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if tg_op = 'UPDATE' then
		perform public.qorpera_keep_claude_notice(new.profile_id, 'automation:' || new.id::text, new.claude_binding_id, new.title);
	else
		perform public.qorpera_clear_claude_notice(old.profile_id, 'automation:' || old.id::text);
	end if;
	return null;
end $$;
create trigger qorpera_surface_automation_claude_notice after update of owner_user_id, claude_binding_id, enabled
	on public.qorpera_surface_automations for each row when (old.claude_binding_id is not null
		and (old.owner_user_id, old.claude_binding_id, old.enabled)
			is distinct from (new.owner_user_id, new.claude_binding_id, new.enabled))
	execute function public.qorpera_surface_automation_claude_notice_done();
create trigger qorpera_surface_automation_claude_notice_deleted after delete on public.qorpera_surface_automations
	for each row when (old.claude_binding_id is not null)
	execute function public.qorpera_surface_automation_claude_notice_done();

select pg_temp.crr_replace(
	'public.qorpera_folder_enqueue_routine_wake(uuid,bigint,uuid,text,text,timestamptz,timestamptz,timestamptz,jsonb)'::regprocedure,
	sides.old, sides.new)
from (values ($old$	v_session uuid;
begin
$old$, $new$	v_session uuid; v_claude text;
begin
$new$),
	($old$	if v_cursor.last_scheduled_for is distinct from p_expected_last_scheduled_for then
$old$, $new$	if v_occurrence.id is null and public.qorpera_binding_claude_login(v_version.sponsor_binding_id) is not null then
		v_claude := public.qorpera_claude_binding_state(v_routine.profile_id, v_version.sponsor_binding_id) ->> 'state';
		if v_claude in ('ended', 'off')
			or (v_cursor.last_scheduled_for = p_scheduled_for and v_cursor.next_due_at = p_next_due_at) then
			return jsonb_build_object('occurrence_id', null, 'status', 'deferred', 'run_id', null,
				'scheduled_for', p_scheduled_for, 'reason', 'Waiting for the Claude login that pays for this routine');
		end if;
	end if;
	if v_cursor.last_scheduled_for is distinct from p_expected_last_scheduled_for then
$new$),
	($old$	if v_occurrence.id is null then
		-- The session the pin trigger will choose, KEY SHARE before admission.
$old$, $new$	if v_claude is not null then
		if p_payload #> '{checkBeforeWake,stateChanged}' = 'true'::jsonb then
			update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp(),
				blocked_reason = 'A newer check of this routine came first'
			where routine_id = p_routine_id and status = 'queued';
		elsif exists (select 1 from public.qorpera_wake_occurrences as wake
			where wake.routine_id = p_routine_id and (wake.status = 'queued' or (wake.status = 'materialized' and exists (
				select 1 from public.qorpera_execution_runs as run join public.qorpera_runner_jobs as job on job.id = run.job_id
				where run.id = wake.run_id and job.status = 'queued')))) then
			update public.qorpera_cloud_routine_schedule_cursors
			set last_scheduled_for = p_scheduled_for, next_due_at = p_next_due_at, updated_at = statement_timestamp()
			where routine_id = p_routine_id and routine_version = p_expected_version and trigger_id = btrim(p_trigger_id);
			return jsonb_build_object('occurrence_id', null, 'status', 'deferred', 'run_id', null,
				'scheduled_for', p_scheduled_for, 'reason', 'An earlier run of this routine still waits');
		end if;
	end if;
	if v_occurrence.id is null then
		-- The session the pin trigger will choose, KEY SHARE before admission.
$new$)) as sides(old, new);

select pg_temp.crr_replace('public.qorpera_routine_occurrence_count(uuid)'::regprocedure,
	$old$where wake.routine_id = p_routine_id$old$, $new$where wake.routine_id = p_routine_id
		and not (wake.status = 'cancelled' and wake.blocked_reason is not distinct from 'A newer check of this routine came first')
		and not (wake.status in ('failed', 'requires_review') and exists (select 1 from public.qorpera_execution_runs as run
			join public.qorpera_runner_jobs as job on job.id = run.job_id
			where run.id = wake.run_id and position('[code=ROUTINE_LOGIN_CHANGED]' in coalesce(job.last_error, '')) > 0))$new$);

create function public.qorpera_run_held_by_login(p_run public.qorpera_execution_runs)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_claude_logins as login where login.status = 'needs_sign_in'
			and login.id = public.qorpera_binding_claude_login(p_run.sponsor_binding_id))
		or (not public.qorpera_run_rate_limit_pause(p_run.id) and (public.qorpera_run_usage_pause(p_run.id) is not null
			or public.qorpera_sponsor_waits_for_usage_limit(p_run.sponsor_binding_id, p_run.sponsor_version)))
$$;
create function public.qorpera_end_left_routine_runs(p_routine_id uuid, p_connection_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job uuid; v_ended boolean := false;
begin
	for v_job in select job.id from public.qorpera_wake_occurrences as wake
		join public.qorpera_execution_runs as run on run.id = wake.run_id
		join public.qorpera_runner_jobs as job on job.id = run.job_id
		where wake.routine_id = p_routine_id and wake.wake_kind = 'routine' and wake.status = 'materialized'
			and job.status = 'queued'
			and public.qorpera_sponsor_binding_connection(run.sponsor_binding_id) is distinct from p_connection_id
			and (public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null
				or exists (select 1 from public.qorpera_claude_login_links as link where link.connection_id = p_connection_id))
			and public.qorpera_run_held_by_login(run)
		order by job.id for update of job skip locked
	loop
		perform public.qorpera_terminalize_runner_attempt(v_job, 'failed',
			'Another login pays for this work now, so this run ended where it waited [code=ROUTINE_LOGIN_CHANGED]', false);
		v_ended := true;
	end loop;
	return v_ended;
end $$;
create function public.qorpera_end_left_runs()
returns void language plpgsql security definer set search_path = '' set lock_timeout = '2s' as $$
declare v_left record;
begin
	if not exists (select 1 from public.qorpera_claude_login_links) then return; end if;
	for v_left in with waiting as materialized (
			select wake.routine_id, wake.run_id, public.qorpera_sponsor_binding_connection(wake.sponsor_binding_id) as held_by
			from public.qorpera_runner_jobs as job
			join public.qorpera_wake_occurrences as wake on wake.run_id = job.run_id and wake.wake_kind = 'routine'
				and wake.status = 'materialized'
			where job.status = 'queued'
		), compared as materialized (
			select waiting.routine_id, waiting.run_id, waiting.held_by,
				public.qorpera_sponsor_binding_connection(payer.binding_id) as connection_id
			from waiting cross join lateral (
				select case when routine.folder_path is not null then (select version.sponsor_binding_id
						from public.qorpera_cloud_routine_versions as version
						where version.routine_id = routine.id and version.version = routine.current_version)
					else automation.claude_binding_id end as binding_id
				from public.qorpera_cloud_routines as routine
				left join public.qorpera_surface_automations as automation on automation.id = routine.client_routine_id
				where routine.id = waiting.routine_id and routine.status in ('active', 'paused')
					and (routine.folder_path is not null or automation.id is not null)
				limit 1) as payer
		)
		select distinct compared.routine_id, compared.connection_id from compared
		join public.qorpera_execution_runs as run on run.id = compared.run_id
		where compared.held_by is distinct from compared.connection_id
			and (public.qorpera_connection_claude_login(compared.held_by) is not null
				or public.qorpera_connection_claude_login(compared.connection_id) is not null)
			and public.qorpera_run_held_by_login(run)
		order by compared.routine_id
		limit 100
	loop
		begin
			perform public.qorpera_end_left_routine_runs(v_left.routine_id, v_left.connection_id);
		exception when others then
			raise warning 'qorpera_end_left_runs, routine %: % (%)', v_left.routine_id, sqlerrm, sqlstate;
		end;
	end loop;
end $$;
select pg_temp.crr_replace('public.qorpera_set_routine_login(uuid,uuid,boolean)'::regprocedure,
	$old$	v_status := v_routine.status; v_reason := v_routine.pause_reason;
$old$, $new$	v_status := v_routine.status; v_reason := v_routine.pause_reason;
	if public.qorpera_end_left_routine_runs(v_routine.id, p_connection_id) then
		if v_status = 'expired' and public.qorpera_routine_occurrence_count(v_routine.id) < v_routine.max_occurrences
			and (v_routine.expires_at is null or v_routine.expires_at > statement_timestamp()) then
			v_status := 'active';
		end if;
	end if;
$new$);
create function public.qorpera_surface_automation_left_login()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_end_left_routine_runs(new.routine_id, public.qorpera_sponsor_binding_connection(new.claude_binding_id));
	return null;
end $$;
create trigger qorpera_surface_automation_left_login after update of owner_user_id, claude_binding_id
	on public.qorpera_surface_automations for each row when (new.owner_user_id is not null and new.routine_id is not null
		and (old.claude_binding_id is not null or new.claude_binding_id is not null)
		and (old.owner_user_id, old.claude_binding_id) is distinct from (new.owner_user_id, new.claude_binding_id))
	execute function public.qorpera_surface_automation_left_login();
select pg_temp.crr_replace(target.fn, target.old, target.new)
from (values ('public.qorpera_get_execution_run_recovery(uuid)'::regprocedure, $old$		'usage_limit', exists ($old$,
		$new$		'usage_limit', position('[code=ROUTINE_LOGIN_CHANGED]' in coalesce(v_job.last_error, '')) = 0 and exists ($new$),
	('public.qorpera_run_sign_in_refused(uuid)'::regprocedure,
		$old$and position('[code=CLAUDE_SIGN_IN_PASSED_BY]' in coalesce(job.last_error, '')) = 0$old$,
		$new$and position('[code=CLAUDE_SIGN_IN_PASSED_BY]' in coalesce(job.last_error, '')) = 0
					and position('[code=ROUTINE_LOGIN_CHANGED]' in coalesce(job.last_error, '')) = 0$new$)) as target(fn, old, new);

select pg_temp.crr_replace('public.qorpera_claude_run_admitted(public.qorpera_execution_runs,uuid)'::regprocedure,
	$old$			else false end
$old$, $new$				or exists (select 1 from public.qorpera_wake_occurrences as wake
					join public.qorpera_cloud_routines as routine on routine.id = wake.routine_id
						and routine.profile_id = p_run.profile_id
					join public.qorpera_cloud_routine_versions as version on version.routine_id = wake.routine_id
						and version.version = wake.routine_version
					where wake.id = p_run.source_id and wake.wake_kind = 'routine' and wake.source_kind = 'schedule'
						and wake.parent_run_id is null and wake.sponsor_binding_id = p_run.sponsor_binding_id
						and version.sponsor_binding_id = p_run.sponsor_binding_id
						and version.created_by_user_id = coalesce(p_run.requested_by_user_id, p_run.created_by_user_id)
						and (routine.folder_path is not null or exists (
							select 1 from public.qorpera_surface_automations as automation
							where automation.id = routine.client_routine_id and automation.profile_id = p_run.profile_id
								and automation.enabled and automation.target_surface_slug is null
								and automation.owner_user_id = version.created_by_user_id
								and automation.claude_binding_id is not null)))
			else false end
$new$);
select pg_temp.crr_replace('public.qorpera_claude_run_choice(public.qorpera_execution_runs)'::regprocedure,
	$old$		if not found then
			select coalesce(worker.claude_model, session.claude_model)$old$,
	$new$		if not found then
			select coalesce(automation.claude_model, v_defaults.conversation_model), coalesce(automation.claude_effort, version.effort)
			into v_model, v_effort
			from public.qorpera_wake_occurrences as wake
			join public.qorpera_cloud_routines as routine on routine.id = wake.routine_id
			join public.qorpera_cloud_routine_versions as version on version.routine_id = wake.routine_id
				and version.version = wake.routine_version
			left join public.qorpera_surface_automations as automation on automation.id = routine.client_routine_id
				and automation.profile_id = routine.profile_id and routine.folder_path is null
			where wake.id = p_run.source_id and wake.wake_kind = 'routine';
		end if;
		if not found then
			select coalesce(worker.claude_model, session.claude_model)$new$);

select pg_temp.crr_replace('public.qorpera_surface_trigger_automation(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$		v_problem := public.qorpera_surface_automation_payer_problem(v_auto.profile_id, v_auto.owner_user_id, null);
$old$, $new$		if v_auto.claude_binding_id is not null then
			if v_auto.owner_user_id is distinct from v_requester then
				return jsonb_build_object('status', 'skipped', 'reason', 'unauthorized');
			end if;
			v_auto.claude_binding_id := public.qorpera_surface_automation_claude_binding(v_auto);
			select sponsor.binding_id, sponsor.version into v_sponsor_binding, v_sponsor_version
			from public.qorpera_execution_sponsor_versions as sponsor
			where sponsor.binding_id = v_auto.claude_binding_id order by sponsor.version desc limit 1;
			v_problem := case when v_sponsor_binding is null then 'no_login' end;
		else
			v_problem := public.qorpera_surface_automation_payer_problem(v_auto.profile_id, v_auto.owner_user_id, null);
		end if;
$new$),
	($old$						w.status = 'queued'
$old$, $new$						(w.status = 'queued' and case when v_auto.claude_binding_id is not null
							then w.sponsor_binding_id = v_auto.claude_binding_id and w.requested_by_user_id = v_requester
							else public.qorpera_binding_claude_login(w.sponsor_binding_id) is null end)
$new$),
	($old$		v_sponsor := public.qorpera_surface_resolve_sponsor(v_auto.profile_id, v_requester);
		v_sponsor_binding := nullif(v_sponsor ->> 'sponsorBindingId', '')::uuid;
		v_sponsor_version := nullif(v_sponsor ->> 'sponsorVersion', '')::bigint;
$old$, $new$		if v_auto.claude_binding_id is null then
			v_sponsor := public.qorpera_surface_resolve_sponsor(v_auto.profile_id, v_requester);
			v_sponsor_binding := nullif(v_sponsor ->> 'sponsorBindingId', '')::uuid;
			v_sponsor_version := nullif(v_sponsor ->> 'sponsorVersion', '')::bigint;
		end if;
$new$)) as sides(old, new);

create or replace function public.qorpera_surface_automation_waits(p_automation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_sessions as session
		where session.origin_ref ->> 'automationId' = p_automation_id::text and session.claude_binding_id is not null
			and session.state in ('queued', 'running', 'reconciling', 'reconciling_running')
			and public.qorpera_claude_binding_owner(session.claude_binding_id) = (select automation.owner_user_id
				from public.qorpera_surface_automations as automation where automation.id = p_automation_id))
		or exists (select 1 from public.qorpera_surface_automations as automation
			join public.qorpera_wake_occurrences as wake on wake.routine_id = automation.routine_id and wake.wake_kind = 'routine'
			where automation.id = p_automation_id and automation.target_surface_slug is null
				and ((wake.status = 'queued' and wake.sponsor_binding_id = automation.claude_binding_id
						and wake.requested_by_user_id = automation.owner_user_id
						and public.qorpera_claude_binding_state(automation.profile_id, automation.claude_binding_id) ->> 'state'
							not in ('ended', 'off'))
					or (wake.status = 'materialized' and public.qorpera_wake_run_live(wake.run_id))))
$$;

create function public.qorpera_tell_automation_owner(p_automation_id uuid, p_stopped boolean, p_since timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_auto public.qorpera_surface_automations%rowtype; v_paid jsonb; v_state text; v_login public.qorpera_claude_logins%rowtype;
begin
	select * into v_auto from public.qorpera_surface_automations where id = p_automation_id;
	if v_auto.claude_binding_id is null then return; end if;
	v_paid := public.qorpera_claude_binding_state(v_auto.profile_id, v_auto.claude_binding_id);
	v_state := v_paid ->> 'state';
	select login.* into v_login from public.qorpera_claude_logins as login where login.id = (v_paid ->> 'login')::uuid;
	if v_state = 'sign_in' and v_login.status = 'needs_sign_in' then
		p_since := v_login.needs_sign_in_at;
	elsif not (p_stopped and v_state in ('ended', 'off')) then
		if v_state in ('ok', 'used_up') then
			perform public.qorpera_clear_claude_notice(v_auto.profile_id, 'automation:' || v_auto.id::text); end if;
		return;
	end if;
	perform public.qorpera_tell_claude_owner(v_auto.profile_id, v_auto.owner_user_id, 'automation:' || v_auto.id::text,
		jsonb_build_object('automationId', v_auto.id, 'title', v_auto.title, 'claude', v_state),
		coalesce(p_since, v_auto.created_at));
end $$;
select pg_temp.crr_replace('public.qorpera_surface_claim_due_automations(integer)'::regprocedure, sides.old, sides.new)
from (values ($old$		if v_auto.claude_binding_id is not null and public.qorpera_surface_automation_waits(v_auto.id) then
$old$, $new$		if v_auto.claude_binding_id is not null then
			perform public.qorpera_tell_automation_owner(v_auto.id, false, null); end if;
		if v_auto.claude_binding_id is not null and public.qorpera_surface_automation_waits(v_auto.id) then
$new$),
	($old$			set status = 'needs_attention', last_run_at = v_auto.prior_run_at
			where id = v_auto.id;
$old$, $new$			set status = 'needs_attention', last_run_at = v_auto.prior_run_at
			where id = v_auto.id;
			perform public.qorpera_tell_automation_owner(v_auto.id, true, v_auto.prior_run_at);
$new$)) as sides(old, new);

create function public.qorpera_member_automation_payer(p_profile_id uuid, p_user_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_binding uuid;
begin
	if not public.qorpera_active_bundle_claude_engine()
		or not public.qorpera_member_routine_first_payer(p_profile_id, p_user_id, null) then return null; end if;
	v_binding := (public.qorpera_member_claude_selection(p_profile_id, p_user_id) ->> 'sponsorBindingId')::uuid;
	if v_binding is null then perform public.qorpera_refuse_claude_unavailable(); end if;
	return v_binding;
end $$;

select pg_temp.crr_replace('public.qorpera_create_surface_automation(uuid,text,text,text,text)'::regprocedure,
	$old$public.qorpera_member_interface_payer(p_company_id, v_user_id) end$old$,
	$new$public.qorpera_member_interface_payer(p_company_id, v_user_id)
			else public.qorpera_member_automation_payer(p_company_id, v_user_id) end$new$);
select pg_temp.crr_replace(
	'public.qorpera_update_surface_automation(uuid,text,text,text,text,boolean)'::regprocedure,
	$old$		v_claude := case when v_target is not null
			then public.qorpera_claude_binding_for_owner(v_row.profile_id, v_user, v_row.claude_binding_id) end;$old$,
	$new$		v_claude := public.qorpera_claude_binding_for_owner(v_row.profile_id, v_user, v_row.claude_binding_id);$new$);
select pg_temp.crr_replace('public.qorpera_answer_surface_automation_offer(uuid,boolean)'::regprocedure,
	$old$				v_claude := public.qorpera_member_interface_payer(v_row.profile_id, v_offer.to_user_id);
$old$,
	$new$				v_claude := public.qorpera_member_interface_payer(v_row.profile_id, v_offer.to_user_id);
			elsif v_row.claude_binding_id is not null then
				v_claude := (public.qorpera_member_claude_selection(v_row.profile_id, v_offer.to_user_id) ->> 'sponsorBindingId')::uuid;
$new$);
select pg_temp.crr_replace(
	'public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)'::regprocedure,
	$old$	if p_action = 'create' and v_payer is not null and nullif(btrim(coalesce(p_target_surface_slug, '')), '') is null then
		raise exception 'A company-wide automation cannot be saved from a conversation on Claude yet' using errcode = '55000';
	end if;
$old$, '');
select pg_temp.crr_replace(
	'public.qorpera_service_manage_surface_automation(uuid,text,uuid,text,text,text,text,boolean)'::regprocedure,
	$old$	elsif p_action = 'delete' then
$old$, $new$	elsif p_action = 'delete' then
		select * into v_row from public.qorpera_surface_automations
		where id = p_automation_id and profile_id = p_company_id for update;
		update public.qorpera_wake_occurrences
		set status = 'cancelled', finished_at = clock_timestamp(), blocked_reason = 'Scheduled agent was deleted'
		where v_row.claude_binding_id is not null and routine_id = v_row.routine_id and wake_kind = 'routine' and status = 'queued';
$new$);

create function public.qorpera_set_automation_login(p_automation_id uuid, p_claude boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_row public.qorpera_surface_automations%rowtype; v_user uuid; v_binding uuid;
begin
	if p_automation_id is null or p_claude is null then
		raise exception 'Automation and login are required' using errcode = '22023'; end if;
	select * into v_row from public.qorpera_surface_automations where id = p_automation_id for update;
	if v_row.id is null then raise exception 'Automation not found' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_row.profile_id, true);
	if v_user is distinct from v_row.owner_user_id then
		raise exception 'Only its owner can choose the login that pays' using errcode = '42501'; end if;
	if v_row.target_surface_slug is not null then
		raise exception 'The coding model decides who pays for this automation' using errcode = '22023'; end if;
	if p_claude then
		v_binding := (public.qorpera_member_claude_selection(v_row.profile_id, v_user) ->> 'sponsorBindingId')::uuid;
		if v_binding is null then perform public.qorpera_refuse_claude_unavailable(); end if;
	elsif public.qorpera_surface_automation_payer_problem(v_row.profile_id, v_user, null) is not null then
		raise exception 'You have no ChatGPT login that can pay for this automation' using errcode = '22023';
	end if;
	update public.qorpera_surface_automations
	set claude_binding_id = v_binding,
		claude_model = case when v_binding is not null then claude_model end,
		claude_effort = case when v_binding is not null then claude_effort end,
		status = case when status = 'needs_attention' then 'idle' else status end, updated_at = clock_timestamp()
	where id = v_row.id returning * into v_row;
	return public.qorpera_surface_automation_json(v_row);
end $$;

create function public.qorpera_claude_login_standing(p_state text, p_resets_at timestamptz)
returns jsonb language sql immutable security definer set search_path = '' as $$
	select jsonb_build_object('state', case p_state when 'ok' then 'ready' when 'ready' then 'ready' when 'used_up' then 'full'
		when 'sign_in' then 'sign_in' else 'none' end, 'used_percent', null, 'resets_at', p_resets_at)
$$;
create or replace function public.qorpera_works_for_login_state(p_profile_id uuid, p_user_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_state jsonb; v_claude jsonb;
begin
	with live as (select * from public.qorpera_member_live_accounts(p_profile_id, p_user_id)),
	used as (select * from public.qorpera_member_logins_used_up(p_profile_id, p_user_id))
	select jsonb_build_object(
		'user_id', p_user_id,
		'state', case
			when exists (select 1 from live) then case when (select used.used_up from used) then 'full' else 'ready' end
			when exists (select 1 from public.qorpera_model_logins as login
				where login.owner_user_id = p_user_id and login.status = 'needs_sign_in') then 'sign_in'
			else 'none' end,
		'used_percent', (select case when max(live.remaining) >= 0 then round(100 - least(100, max(live.remaining))) end
			from live),
		'resets_at', (select used.resets_at from used))
	into v_state;
	if v_state ->> 'state' in ('sign_in', 'none') and public.qorpera_active_bundle_claude_engine() then
		v_claude := public.qorpera_member_claude_state(p_profile_id, p_user_id);
		if v_claude ->> 'state' <> 'none' then
			v_state := v_state || public.qorpera_claude_login_standing(v_claude ->> 'state', (v_claude ->> 'resetsAt')::timestamptz);
		end if;
	end if;
	return v_state;
end $$;
select pg_temp.crr_replace('public.qorpera_read_company_standing(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$		select earliest.user_id, earliest.waits_from, public.qorpera_works_for_login_state(p_profile_id, earliest.user_id) as login
$old$, $new$		select earliest.user_id, earliest.waits_from, case when earliest.claude is null
			then public.qorpera_works_for_login_state(p_profile_id, earliest.user_id)
			else (select public.qorpera_claude_login_standing(paid.state ->> 'state', (paid.state ->> 'resetsAt')::timestamptz)
				from (select public.qorpera_claude_binding_state(p_profile_id, earliest.claude) as state) as paid) end as login
$new$),
	($old$			select distinct on (paid.user_id) paid.user_id, paid.waits_from
$old$, $new$			select distinct on (paid.user_id, paid.claude) paid.user_id, paid.claude, paid.waits_from
$new$),
	($old$					greatest(wake.created_at, wake.not_before) as waits_from
$old$, $new$					case when public.qorpera_binding_claude_login(version.sponsor_binding_id) is not null
						and public.qorpera_active_bundle_claude_engine() then version.sponsor_binding_id end as claude,
					greatest(wake.created_at, wake.not_before) as waits_from
$new$),
	($old$			order by paid.user_id, paid.waits_from
$old$, $new$			order by paid.user_id, paid.claude, paid.waits_from
$new$)) as sides(old, new);

drop function pg_temp.crr_replace(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_tell_claude_owner(uuid,uuid,text,jsonb,timestamptz)',
		'public.qorpera_clear_claude_notice(uuid,text)',
		'public.qorpera_close_claude_notices()',
		'public.qorpera_claude_sign_in_missing(uuid,uuid)',
		'public.qorpera_routine_run_waits(uuid)',
		'public.qorpera_keep_claude_notice(uuid,text,uuid,text)',
		'public.qorpera_run_held_by_login(public.qorpera_execution_runs)',
		'public.qorpera_end_left_routine_runs(uuid,uuid)',
		'public.qorpera_end_left_runs()',
		'public.qorpera_surface_automation_left_login()',
		'public.qorpera_routine_claude_stops(public.qorpera_cloud_routines,public.qorpera_cloud_routine_versions)',
		'public.qorpera_routine_wake_claude_notice()',
		'public.qorpera_routine_claude_notice_done()',
		'public.qorpera_surface_automation_claude_notice_done()',
		'public.qorpera_tell_automation_owner(uuid,boolean,timestamptz)',
		'public.qorpera_member_automation_payer(uuid,uuid)',
		'public.qorpera_claude_login_standing(text,timestamptz)',
		'public.qorpera_set_automation_login(uuid,boolean)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
grant execute on function public.qorpera_set_automation_login(uuid,boolean) to authenticated;

do $$
declare v_definition text := pg_get_functiondef('public.qorpera_company_state_index_routine(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure);
	c_old constant text := $old$folder_retired_at = null, updated_at = statement_timestamp()
	where id = v_id;
$old$;
begin
	if (length(v_definition) - length(replace(v_definition, c_old, ''))) / length(c_old) <> 1 then
		raise exception '20260930995000 anchor differs in qorpera_company_state_index_routine'; end if;
	execute replace(v_definition, c_old, c_old || $new$	if not v_paid and v_reason = 'needs_model_account' then
		perform public.qorpera_tell_claude_owner(p_profile_id, public.qorpera_claude_binding_owner(v_pay.binding_id),
			'routine:' || v_id::text, jsonb_build_object('routineId', v_id, 'staffAgentId', v_owner, 'title', p_parse ->> 'title',
				'claude', paid.state))
		from (select public.qorpera_claude_binding_state(p_profile_id, v_pay.binding_id) ->> 'state' as state
			where public.qorpera_binding_claude_login(v_pay.binding_id) is not null) as paid
		where paid.state in ('ended', 'off');
	end if;
$new$);
end $$;

do $$
declare v_definition text := pg_get_functiondef('public.qorpera_claude_run_admitted(public.qorpera_execution_runs,uuid)'::regprocedure);
	c_old constant text := $old$and (routine.folder_path is not null or exists ($old$;
begin
	if (length(v_definition) - length(replace(v_definition, c_old, ''))) / length(c_old) <> 1 then
		raise exception '20260930995000 anchor differs in qorpera_claude_run_admitted'; end if;
	execute replace(v_definition, c_old, $new$and ((routine.folder_path is not null and not exists (
								select 1 from public.qorpera_surface_automations as other where other.id = routine.client_routine_id))
							or routine.folder_path is null and exists ($new$);
end $$;
