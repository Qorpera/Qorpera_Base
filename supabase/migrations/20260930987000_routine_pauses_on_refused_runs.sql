-- A routine whose runs the model provider refuses pauses and tells the member who pays (26 December 2026: from
-- 19 December every scheduled run was refused within seconds of its start, and each routine went on trying).
--
-- qorpera_routine_authorization_outcome pauses a routine that cannot START three times in a row. A run that starts and
-- is then refused ends its wake as 'requires_review' and was counted nowhere.
--
-- Three refused runs in a row, the first at least a day before the last, pause the routine as 'needs_model_account'.
-- The day keeps a burst apart from a lasting refusal: work that waited through an outage starts all at once.
-- A completed run or a resume starts the count again. Usage limits, rate limits and provider outages pass by
-- themselves and never count.

alter table public.qorpera_cloud_routines
	add column provider_refusals integer not null default 0 check (provider_refusals >= 0),
	add column provider_refused_since timestamptz,
	add constraint qorpera_cloud_routines_provider_refusals
		check ((provider_refusals = 0) = (provider_refused_since is null));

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
	v_now timestamptz := clock_timestamp();
begin
	if new.wake_kind <> 'routine' or new.routine_id is null or new.status = old.status then return null; end if;
	if new.status = 'completed' then
		update public.qorpera_cloud_routines set provider_refusals = 0, provider_refused_since = null
		where id = new.routine_id and provider_refusals <> 0;
		return null;
	end if;
	if new.status not in ('failed', 'requires_review') or not public.qorpera_run_refused_by_provider(new.run_id) then
		return null;
	end if;

	-- WHY: the scheduled agent before its routine, the order qorpera_surface_trigger_automation takes them in.
	select id into v_auto from public.qorpera_surface_automations
	where routine_id = new.routine_id and enabled for update;

	update public.qorpera_cloud_routines
	set provider_refusals = provider_refusals + 1, provider_refused_since = coalesce(provider_refused_since, v_now)
	where id = new.routine_id
	returning * into v_routine;
	if v_routine.id is null or v_routine.status <> 'active' or v_routine.provider_refusals < 3
		or v_routine.provider_refused_since > v_now - interval '1 day' then
		return null;
	end if;

	update public.qorpera_cloud_routines
	set status = 'paused', pause_reason = 'needs_model_account', updated_at = v_now
	where id = v_routine.id;
	-- WHY: a scheduled agent sets its routine active at every start, so it is switched off too.
	update public.qorpera_surface_automations
	set enabled = false, status = 'needs_attention', next_run_at = null, updated_at = v_now
	where id = v_auto;

	select connection.owner_user_id into v_owner
	from public.qorpera_execution_sponsor_versions sponsor
	join public.qorpera_provider_connections connection on connection.id = sponsor.provider_connection_id
	where sponsor.binding_id = new.sponsor_binding_id and sponsor.version = new.sponsor_version;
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

create function public.qorpera_routine_resume_forgets_refusals()
returns trigger language plpgsql set search_path = '' as $$
begin
	new.provider_refusals := 0;
	new.provider_refused_since := null;
	return new;
end $$;
revoke all on function public.qorpera_routine_resume_forgets_refusals() from public, anon, authenticated, service_role;
create trigger qorpera_cloud_routine_resume_forgets_refusals
	before update of status on public.qorpera_cloud_routines
	for each row when (old.status = 'paused' and new.status = 'active')
	execute function public.qorpera_routine_resume_forgets_refusals();
