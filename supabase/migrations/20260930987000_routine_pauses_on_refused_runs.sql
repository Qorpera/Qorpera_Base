set local lock_timeout = '3s';

alter table public.qorpera_cloud_routines
	add column provider_refusals integer not null default 0 check (provider_refusals >= 0),
	add column provider_refused_since timestamptz,
	add column provider_refused_connection_id uuid,
	add constraint qorpera_cloud_routines_provider_refusals
		check ((provider_refusals = 0) = (provider_refused_since is null)),
	drop constraint qorpera_cloud_routines_pause_reason_check,
	add constraint qorpera_cloud_routines_pause_reason_check check (pause_reason is null or pause_reason in
		('agent', 'member', 'needs_model_account', 'authorization_failed', 'agent_archived', 'provider_refused'));

create function pg_temp.rprr_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then raise exception '20260930987000 anchor found % time(s) in %', v_found, p_target; end if;
	execute replace(v_definition, p_old, p_new);
end $$;
select pg_temp.rprr_replace(
	'public.qorpera_company_state_routine_resumes(public.qorpera_cloud_routines,jsonb,jsonb,text)'::regprocedure,
	$old$p_row.pause_reason in ('member', 'authorization_failed', 'needs_model_account')$old$,
	$new$p_row.pause_reason in ('member', 'authorization_failed', 'needs_model_account', 'provider_refused')$new$);
select pg_temp.rprr_replace('public.qorpera_set_routine_login(uuid,uuid)'::regprocedure,
	$old$if v_status = 'paused' and v_reason = 'needs_model_account' then$old$,
	$new$if v_status = 'paused' and v_reason in ('needs_model_account', 'provider_refused') then$new$);
drop function pg_temp.rprr_replace(regprocedure, text, text);

create function public.qorpera_run_refused_by_provider(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (
		select 1
		from public.qorpera_execution_runs run
		join public.qorpera_runner_jobs job on job.id = run.job_id
		where run.id = p_run_id and job.status = 'failed'
			and strpos(coalesce(job.last_error, ''), '[code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]') > 0
	) and not exists (
		select 1 from public.qorpera_provider_connection_usage_signals signal
		where signal.run_id = p_run_id and signal.signal_kind in ('usage_limit', 'rate_limited', 'provider_outage')
	)
$$;
revoke all on function public.qorpera_run_refused_by_provider(uuid) from public, anon, authenticated, service_role;

create function public.qorpera_routine_provider_refusal()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_routine public.qorpera_cloud_routines%rowtype;
	v_auto uuid;
	v_owner uuid;
	v_title text;
	v_connection uuid;
	v_now timestamptz := clock_timestamp();
begin
	if new.wake_kind <> 'routine' or new.routine_id is null or new.status = old.status then return null; end if;
	if new.status = 'completed' then
		update public.qorpera_cloud_routines set provider_refusals = 0, provider_refused_since = null,
			provider_refused_connection_id = null
		where id = new.routine_id and provider_refusals <> 0;
		return null;
	end if;
	-- WHY: one refused run ends its wake twice, first as 'failed' and then as 'requires_review'.
	if old.status <> 'materialized' or new.status not in ('failed', 'requires_review')
		or not public.qorpera_run_refused_by_provider(new.run_id) then
		return null;
	end if;

	-- WHY: the scheduled agent before its routine, the order qorpera_surface_trigger_automation takes them in.
	select id into v_auto from public.qorpera_surface_automations
	where routine_id = new.routine_id and enabled for update;

	select connection.id, connection.owner_user_id into v_connection, v_owner
	from public.qorpera_execution_sponsor_versions sponsor
	join public.qorpera_provider_connections connection on connection.id = sponsor.provider_connection_id
	where sponsor.binding_id = new.sponsor_binding_id and sponsor.version = new.sponsor_version;
	update public.qorpera_cloud_routines
	set provider_refusals = case when provider_refused_connection_id is distinct from v_connection then 1
			else provider_refusals + 1 end,
		provider_refused_since = case when provider_refused_connection_id is distinct from v_connection then v_now
			else coalesce(provider_refused_since, v_now) end,
		provider_refused_connection_id = v_connection
	where id = new.routine_id
	returning * into v_routine;
	-- WHY: the day keeps a burst apart from a lasting refusal, since work that waited through an outage starts all at once.
	if v_routine.id is null or v_routine.status <> 'active' or v_routine.provider_refusals < 3
		or v_routine.provider_refused_since > v_now - interval '1 day' then
		return null;
	end if;

	update public.qorpera_cloud_routines
	set status = 'paused', pause_reason = 'provider_refused', updated_at = v_now
	where id = v_routine.id;
	-- WHY: a scheduled agent sets its routine active at every start, so it is switched off too.
	update public.qorpera_surface_automations
	set enabled = false, status = 'needs_attention', next_run_at = null, updated_at = v_now
	where id = v_auto;

	v_owner := coalesce(v_owner, new.requested_by_user_id);
	select version.title into v_title from public.qorpera_cloud_routine_versions version
	where version.routine_id = v_routine.id and version.version = v_routine.current_version;
	if v_owner is not null then
		insert into public.qorpera_member_notifications(profile_id, user_id, kind, subject, dedupe_key)
		values (new.profile_id, v_owner, 'routine_needs_model_account',
			jsonb_build_object('routineId', v_routine.id, 'staffAgentId', new.staff_agent_id,
				'title', coalesce(v_title, ''), 'refused', true), 'routine:' || v_routine.id::text)
		on conflict do nothing;
	end if;
	return null;
end $$;
revoke all on function public.qorpera_routine_provider_refusal() from public, anon, authenticated, service_role;
create trigger qorpera_wake_routine_provider_refusal
	after update of status on public.qorpera_wake_occurrences
	for each row execute function public.qorpera_routine_provider_refusal();

create function public.qorpera_routine_refusal_pause_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.status = 'active' and old.status <> 'active' then
		new.provider_refusals := 0;
		new.provider_refused_since := null;
		new.provider_refused_connection_id := null;
	end if;
	if old.status = 'paused' and old.pause_reason = 'provider_refused' then
		update public.qorpera_member_notifications set acknowledged_at = clock_timestamp()
		where profile_id = new.profile_id and kind = 'routine_needs_model_account'
			and dedupe_key = 'routine:' || new.id::text and acknowledged_at is null;
	end if;
	return new;
end $$;
revoke all on function public.qorpera_routine_refusal_pause_ended() from public, anon, authenticated, service_role;
create trigger qorpera_cloud_routine_refusal_pause_ended
	before update of status, pause_reason on public.qorpera_cloud_routines
	for each row when (new.status <> old.status or new.pause_reason is distinct from old.pause_reason)
	execute function public.qorpera_routine_refusal_pause_ended();
