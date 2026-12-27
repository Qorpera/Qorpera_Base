set local lock_timeout = '3s';

do $$ begin
	if exists (select 1 from pg_attribute where attrelid = 'public.qorpera_company_machine_boots'::regclass
		and attname = 'unpaused' and not attisdropped) then
		raise exception '20260930999000 is already applied'; end if;
end $$;

alter table public.qorpera_company_machine_boots add column unpaused boolean not null default false,
	drop constraint qorpera_company_machine_boots_placement_id_boot_id_key;
create index qorpera_company_machine_boots_placement on public.qorpera_company_machine_boots (placement_id, boot_id);
comment on table public.qorpera_company_machine_boots is
	'One row for every time a company machine came up, with the ask it answered: a boot, or a wake from a pause in the boot it had before (unpaused).';
comment on column public.qorpera_company_machine_boots.unpaused is
	'The placement ran in this boot before: the machine slept paused in its node''s memory and this wake let it go on, without a boot.';
alter table public.qorpera_company_machine_placements add column boot_due boolean not null default false, add column slept_boot_id uuid;
comment on column public.qorpera_company_machine_placements.boot_due is
	'An agent or a member stopped the machine since this placement last booted, asleep or awake: its next start is a boot.';
comment on column public.qorpera_company_machine_placements.slept_boot_id is
	'The boot the machine last fell asleep in, until it runs again: a guest that reports it was paused, not booted.';

create function pg_temp.machine_pause_patch(p_function regprocedure, p_pairs text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_index integer;
begin
	for v_index in 1 .. cardinality(p_pairs) by 2 loop
		if (length(v_definition) - length(replace(v_definition, p_pairs[v_index], ''))) / length(p_pairs[v_index]) <> 1 then
			raise exception '20260930999000 anchor differs in %: %', p_function, left(p_pairs[v_index], 80); end if;
		v_definition := replace(v_definition, p_pairs[v_index], p_pairs[v_index + 1]);
	end loop;
	execute v_definition;
end $$;

create function public.qorpera_company_machine_may_pause(p_machine public.qorpera_company_machines,
	p_placement public.qorpera_company_machine_placements, p_executor public.qorpera_machine_executors)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(p_placement.retired_at is null and p_placement.removed_at is null and p_executor.enabled
		and exists (select 1 from public.qorpera_runtime_nodes node
			where node.machine_id_sha256 = p_executor.machine_id_sha256 and node.enabled)
		and p_machine.lifetime = 'task' and p_machine.desired_state in ('running', 'stopped') and not p_placement.boot_due
		and (p_placement.binding ->> 'project', p_placement.binding ->> 'storagePool', p_placement.binding ->> 'network',
			p_placement.binding ->> 'providerId')
			= (p_executor.policy ->> 'project', p_executor.policy ->> 'storagePool', p_executor.policy ->> 'network',
				p_executor.policy ->> 'providerId')
		and not public.qorpera_company_execution_paused(p_machine.profile_id), false)
$$;
revoke all on function public.qorpera_company_machine_may_pause(public.qorpera_company_machines,
	public.qorpera_company_machine_placements, public.qorpera_machine_executors)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

select pg_temp.machine_pause_patch('public.qorpera_list_executor_machines(text,text)'::regprocedure, array[
	$old$'stopDue',(placement.retired_at is not null or machine.desired_state <> 'running') and state.reserved,$old$,
	$new$'stopDue',(placement.retired_at is not null or machine.desired_state <> 'running') and state.reserved,
			'mayPause',public.qorpera_company_machine_may_pause(machine, placement, executor),$new$]);

select pg_temp.machine_pause_patch(
	'public.qorpera_set_company_machine_desired(public.qorpera_company_machines,text,text)'::regprocedure, array[
	$old$if v_machine.removed_at is not null or v_machine.desired_state = 'deleted' or v_machine.desired_state = p_desired then return v_machine; end if;$old$,
	$new$if v_machine.removed_at is not null or v_machine.desired_state = 'deleted' then return v_machine; end if;
	if p_desired = 'stopped' and p_by <> 'kernel' then
		update public.qorpera_company_machine_placements set boot_due = true
		where machine_id = v_machine.id and retired_at is null and removed_at is null;
	end if;
	if v_machine.desired_state = p_desired then return v_machine; end if;$new$]);

select pg_temp.machine_pause_patch('public.qorpera_mark_company_machine_running(uuid,text,text,text,uuid)'::regprocedure, array[
	$old$if v_placement.boot_id is distinct from p_boot_id then$old$,
	$new$if v_placement.boot_id is distinct from p_boot_id and v_placement.boot_due
		and v_placement.slept_boot_id = p_boot_id then
		return jsonb_build_object('state','kept','reason','MACHINE_BOOT_DUE','machine',public.qorpera_company_machine_view(v_machine));
	end if;
	if v_placement.boot_id is distinct from p_boot_id then$new$,
	$old$set running_at = clock_timestamp(), boot_id = p_boot_id where id = v_placement.id;$old$,
	$new$set running_at = clock_timestamp(), boot_id = p_boot_id, boot_due = false, slept_boot_id = null where id = v_placement.id;$new$,
	$old$asked_by, restarted)$old$, $new$asked_by, restarted, unpaused)$new$,
	$old$where answered.machine_id = v_machine.id and answered.ready_at >= v_machine.wanted_at)$old$,
	$new$where answered.machine_id = v_machine.id and answered.ready_at >= v_machine.wanted_at),
			coalesce(v_placement.slept_boot_id = p_boot_id, false)$new$,
	$old$on conflict (placement_id, boot_id) do nothing;$old$, $new$;$new$]);

select pg_temp.machine_pause_patch('public.qorpera_suspend_company_machine(uuid,text,text,text)'::regprocedure, array[
	$old$update public.qorpera_company_machine_placements set running_at = null, boot_id = null where id = v_placement.id returning * into v_placement;$old$,
	$new$update public.qorpera_company_machine_placements set running_at = null, boot_id = null,
		slept_boot_id = coalesce(boot_id, slept_boot_id) where id = v_placement.id returning * into v_placement;
	update public.qorpera_company_home_sessions set closed_at = clock_timestamp(), close_reason = 'boot_ended'
	where placement_id = v_placement.id and closed_at is null;$new$]);

select pg_temp.machine_pause_patch('public.qorpera_authorize_executor_machine(uuid,text,text,text,text)'::regprocedure, array[
	$old$if p_intent = 'stop' then$old$,
	$new$-- WHY: asleep, it gave its room back; powering off what stayed paused decides nothing about the wake it waits for.
	if p_intent = 'stop' and v_placement.retired_at is null and v_machine.desired_state = 'running'
		and v_demand.suspended_at is not null then null;
	elsif p_intent = 'stop' then$new$]);

select pg_temp.machine_pause_patch(
	'public.qorpera_record_company_machine_stop(uuid,text,text,text,uuid,jsonb,boolean)'::regprocedure, array[
	$old$insert into public.qorpera_company_machine_container_stops(machine_id,$old$,
	$new$insert into public.qorpera_company_machine_container_stops as told(machine_id,$new$,
	$old$on conflict (machine_id, boot_id) do nothing;$old$,
	$new$on conflict (machine_id, boot_id) do update set staff_agent_id = excluded.staff_agent_id,
			conversation_run_id = excluded.conversation_run_id, session_id = excluded.session_id, ended_at = excluded.ended_at,
			end_reason = excluded.end_reason, told_run_id = null, told_at = null
		where told.ended_at < v_placement.running_at;$new$]);

select pg_temp.machine_pause_patch('public.qorpera_folder_view_valid(public.qorpera_folder_views)'::regprocedure, array[
	$old$and p.boot_id = p_view.boot_id)$old$,
	$new$and p.boot_id = p_view.boot_id and p_view.created_at >= p.running_at)$new$]);

drop function pg_temp.machine_pause_patch(regprocedure, text[]);

do $$ declare v_owner name; begin
	foreach v_owner in array array(select distinct pg_get_userbyid(proowner) from pg_proc where oid in (
		'public.qorpera_list_executor_machines(text,text)'::regprocedure,
		'public.qorpera_mark_company_machine_running(uuid,text,text,text,uuid)'::regprocedure,
		'public.qorpera_suspend_company_machine(uuid,text,text,text)'::regprocedure,
		'public.qorpera_authorize_executor_machine(uuid,text,text,text,text)'::regprocedure,
		'public.qorpera_record_company_machine_stop(uuid,text,text,text,uuid,jsonb,boolean)'::regprocedure)) loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception 'A function 20260930999000 patches has an API owner'; end if;
		if v_owner is distinct from current_user then
			execute format('grant execute on function public.qorpera_company_machine_may_pause(public.qorpera_company_machines, '
				'public.qorpera_company_machine_placements, public.qorpera_machine_executors) to %I', v_owner);
			execute format('grant select, update on public.qorpera_company_home_sessions, '
				'public.qorpera_company_machine_container_stops to %I', v_owner);
		end if;
	end loop;
end $$;
