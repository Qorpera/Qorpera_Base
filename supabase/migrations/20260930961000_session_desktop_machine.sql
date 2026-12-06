
do $$ begin
	if to_regclass('public.qorpera_surface_session_computers') is not null then
		raise exception '20260930961000 is already applied'; end if;
	if to_regprocedure('public.qorpera_member_machine_desktop_start_begin(uuid,uuid,text)') is null
		or to_regprocedure('public.qorpera_member_machine_desktop_open_check(uuid,uuid,uuid)') is null
		or to_regprocedure('public.qorpera_member_machine_desktop_start_authority(uuid,text,text)') is null
		or to_regprocedure('public.qorpera_member_start_agent_computer(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_list_agent_machines(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_surface_mint_preview_pass(uuid,uuid,text,uuid)') is null
		or to_regprocedure('public.qorpera_surface_upsert_preview(public.qorpera_surfaces,text,uuid[],uuid)') is null
		or to_regprocedure('public.qorpera_surface_preview_slot_host(text,integer)') is null
		or to_regprocedure('public.qorpera_site_hosts_on()') is null then
		raise exception '20260930961000 needs a member''s open (20260930758000), a member''s computer (20260930730000) and the native edge previews (20260930916000)'; end if;
end $$;

set local lock_timeout = '3s';

create function pg_temp.session_desktop_machine_patched(p_function regprocedure, p_pairs text[]) returns text
language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function); v_index integer;
begin
	if position('qorpera_surface_session_computers' in v_definition) > 0 then
		raise exception '20260930961000 is already in %', p_function; end if;
	if coalesce(cardinality(p_pairs), 0) = 0 or cardinality(p_pairs) % 2 <> 0 or array_position(p_pairs, null) is not null then
		raise exception '20260930961000 pairs differ in %', p_function; end if;
	for v_index in 1 .. cardinality(p_pairs) by 2 loop
		if p_pairs[v_index] = '' or (length(v_definition) - length(replace(v_definition, p_pairs[v_index], '')))
			/ length(p_pairs[v_index]) <> 1 then
			raise exception '20260930961000 anchor differs in %: %', p_function, left(p_pairs[v_index], 80); end if;
		v_definition := replace(v_definition, p_pairs[v_index], p_pairs[v_index + 1]);
	end loop;
	return v_definition;
end $$;

create table public.qorpera_surface_session_computers (
	surface_session_id uuid primary key references public.qorpera_surface_sessions(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	machine_id uuid not null unique references public.qorpera_company_machines(id) on delete cascade,
	target text not null check (target in ('session', 'live')),
	started_by_user_id uuid not null,
	created_at timestamptz not null,
	updated_at timestamptz not null,
	ended_at timestamptz
);
create index qorpera_surface_session_computers_profile on public.qorpera_surface_session_computers (profile_id);
create index qorpera_surface_session_computers_ended on public.qorpera_surface_session_computers (ended_at)
	where ended_at is not null;
alter table public.qorpera_surface_session_computers enable row level security;
revoke all on table public.qorpera_surface_session_computers
	from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_company_machine_desktop_starts
	add column open_session_id uuid references public.qorpera_surface_sessions(id) on delete cascade,
	add column open_site_host text constraint qorpera_company_machine_desktop_starts_open_site_host
		check (open_site_host is null or (octet_length(open_site_host) <= 253 and open_site_host ~ '^[a-z0-9.-]+$')),
	add column open_site_version_id uuid;
alter table public.qorpera_company_machine_desktop_starts drop constraint qorpera_company_machine_desktop_starts_open_fields;
alter table public.qorpera_company_machine_desktop_starts add constraint qorpera_company_machine_desktop_starts_open_fields check (
	(open_path is null and open_session_id is null and open_generation is null and open_checked_at is null)
	or (num_nonnulls(open_path, open_session_id) = 1 and open_generation is not null and open_generation >= 0));
alter table public.qorpera_company_machine_desktop_starts add constraint qorpera_company_machine_desktop_starts_open_site
	check ((open_session_id is null) = (open_site_host is null)
		and (open_site_version_id is null or open_session_id is not null));

create function public.qorpera_session_computer_site(p_session public.qorpera_surface_sessions, p_target text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_surface public.qorpera_surfaces%rowtype;
	v_site public.qorpera_company_sites%rowtype;
	v_changes uuid[];
	v_preview public.qorpera_surface_previews%rowtype;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_session.surface_id and profile_id = p_session.profile_id;
	if v_surface.id is null or v_surface.status <> 'active' or v_surface.site_id is null then
		return jsonb_build_object('state', 'refused', 'reason', 'SITE_UNAVAILABLE'); end if;
	select * into v_site from public.qorpera_company_sites
	where id = v_surface.site_id and profile_id = v_surface.profile_id and kind = 'files' and taken_down_at is null;
	if v_site.id is null or not public.qorpera_site_hosts_on() then
		return jsonb_build_object('state', 'refused', 'reason', 'SITE_UNAVAILABLE'); end if;
	if p_target = 'session' and v_surface.source_kind = 'code_repo' then
		select coalesce(array_agg(picked.id order by picked.created_at, picked.seq, picked.id), '{}'::uuid[]) into v_changes
		from (select change.id, change.created_at, change.seq, row_number() over (
				partition by coalesce(change.option_group_key, change.id::text) order by change.seq, change.id) as option_rank
			from public.qorpera_surface_changes as change
			where change.surface_id = v_surface.id and change.profile_id = v_surface.profile_id
				and change.session_id = p_session.id and change.status in ('staged', 'conflicted')) as picked
		where picked.option_rank = 1;
		if cardinality(v_changes) > 0 then
			v_preview := public.qorpera_surface_upsert_preview(v_surface, v_surface.live_head_sha, v_changes, null);
			if v_preview.status <> 'ready' or v_preview.site_version_id is null or v_preview.expires_at <= clock_timestamp() then
				return jsonb_build_object('state', 'refused', 'reason', 'PREVIEW_NOT_READY'); end if;
			return jsonb_build_object('state', 'ok', 'siteId', v_site.id,
				'host', public.qorpera_surface_preview_slot_host(v_site.slug, 0), 'versionId', v_preview.site_version_id);
		end if;
	end if;
	if v_site.current_version_id is null and v_site.live_deployment_id is null then
		return jsonb_build_object('state', 'refused', 'reason', 'SITE_NOT_LIVE'); end if;
	if not (v_site.is_public
			and coalesce((select settings.public_enabled from public.qorpera_site_settings as settings), false))
		and coalesce((select settings.enabled and settings.domains_enabled from public.qorpera_site_settings as settings), false)
		and exists (select 1 from public.qorpera_company_site_domains as domain
			where domain.site_id = v_site.id and domain.is_primary and domain.status in ('dns_verified', 'tls_active')) then
		return jsonb_build_object('state', 'refused', 'reason', 'SITE_PRIVATE_ON_CUSTOM_DOMAIN'); end if;
	return jsonb_build_object('state', 'ok', 'siteId', v_site.id,
		'host', v_site.slug || '.' || public.qorpera_site_preview_domain(), 'versionId', null);
end
$$;
revoke all on function public.qorpera_session_computer_site(public.qorpera_surface_sessions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_session_computers_per_company() returns integer
language sql immutable set search_path = '' as $$ select 3 $$;
revoke all on function public.qorpera_session_computers_per_company()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_session_computers_full(p_profile_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
	select (select count(*) from public.qorpera_surface_session_computers as link
		join public.qorpera_company_machines as machine on machine.id = link.machine_id
		where link.profile_id = p_profile_id and machine.removed_at is null and machine.desired_state = 'running')
		>= public.qorpera_session_computers_per_company()
$$;
revoke all on function public.qorpera_session_computers_full(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_session_computer_wake_full(p_machine public.qorpera_company_machines) returns boolean
language sql stable security definer set search_path = '' as $$
	select p_machine.desired_state <> 'running'
		and exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = p_machine.id)
		and public.qorpera_session_computers_full(p_machine.profile_id)
$$;
revoke all on function public.qorpera_session_computer_wake_full(public.qorpera_company_machines)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_member_start_session_computer(p_profile_id uuid, p_surface_session_id uuid, p_target text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	c_cpus constant integer := 2;
	c_memory_gib constant bigint := 4;
	c_disk_gib constant bigint := 40;
	v_now timestamptz;
	v_session public.qorpera_surface_sessions%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_link public.qorpera_surface_session_computers%rowtype;
	v_machine public.qorpera_company_machines%rowtype;
	v_staff public.qorpera_profile_staff%rowtype;
	v_environment uuid; v_slug text; v_name text; v_member text; v_number integer := 1; v_admission jsonb;
begin
	if auth.uid() is null or p_profile_id is null or p_surface_session_id is null or p_target is null
		or p_target not in ('session', 'live') then
		raise exception 'Session computer start is invalid' using errcode = '22023'; end if;
	if not public.qorpera_can_write_profile(p_profile_id) then
		raise exception 'Company is unavailable' using errcode = '42501'; end if;
	perform public.qorpera_assert_surface_member(p_profile_id, true);
	perform public.qorpera_assert_surfaces_enabled();
	perform public.qorpera_folder_machine_fence(p_profile_id);
	perform 1 from public.qorpera_profile_members where profile_id = p_profile_id and user_id = auth.uid() for key share;
	if not public.qorpera_can_write_profile(p_profile_id) then
		raise exception 'Company is unavailable' using errcode = '42501'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || p_profile_id::text, 0));
	v_now := clock_timestamp();
	select * into v_session from public.qorpera_surface_sessions
	where id = p_surface_session_id and profile_id = p_profile_id and state <> 'discarded';
	if v_session.id is null then
		raise exception 'Session is unavailable' using errcode = '42501'; end if;
	select * into v_surface from public.qorpera_surfaces where id = v_session.surface_id;
	if v_surface.status <> 'active' or v_surface.site_id is null then
		return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused', 'reason', 'SITE_UNAVAILABLE');
	end if;
	select * into v_link from public.qorpera_surface_session_computers where surface_session_id = v_session.id for update;
	if v_link.machine_id is not null then
		select * into v_machine from public.qorpera_company_machines
		where id = v_link.machine_id and removed_at is null and desired_state <> 'deleted' for update;
		if v_machine.id is not null then
			if v_machine.desired_state <> 'running' then
				if public.qorpera_session_computers_full(p_profile_id) then
					return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused',
						'reason', 'SESSION_COMPUTERS_FULL');
				end if;
				update public.qorpera_company_machines set desired_state = 'running', desired_by = 'member', wanted_at = v_now,
					last_used_at = v_now, updated_at = v_now
				where id = v_machine.id returning * into v_machine;
				update public.qorpera_company_machine_placements set stop_authorized_at = null
				where id = (public.qorpera_company_machine_placement(v_machine.id)).id;
			end if;
			update public.qorpera_surface_session_computers set target = p_target, updated_at = v_now,
				ended_at = case when v_session.state = 'completed' then coalesce(ended_at, v_now) end
			where surface_session_id = v_session.id;
			return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'existing', 'target', p_target,
				'staffAgentId', v_machine.started_by_staff_agent_id,
				'machine', jsonb_build_object('machineId', v_machine.id, 'name', v_machine.name,
					'state', public.qorpera_company_machine_state(v_machine)));
		end if;
		if v_link.created_at > v_now - interval '1 minute' then
			return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused', 'reason', 'START_TOO_SOON');
		end if;
	end if;
	select staff.* into v_staff from public.qorpera_runtime_workers as worker
	join public.qorpera_profile_staff as staff on staff.profile_id = worker.profile_id and staff.staff_agent_id = worker.staff_agent_id
	where worker.id = v_session.worker_id and worker.profile_id = p_profile_id
		and staff.deleted_at is null and staff.employment_status = 'active'
	for key share of staff;
	if v_staff.staff_agent_id is null then
		select staff.* into v_staff from public.qorpera_company_cofounders as cofounder
		join public.qorpera_profile_staff as staff on staff.profile_id = cofounder.profile_id
			and staff.staff_agent_id = cofounder.staff_agent_id
		where cofounder.profile_id = p_profile_id and staff.deleted_at is null and staff.employment_status = 'active'
		for key share of staff;
	end if;
	if v_staff.staff_agent_id is null then
		return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused', 'reason', 'AGENT_UNAVAILABLE');
	end if;
	if public.qorpera_session_computers_full(p_profile_id) then
		return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused',
			'reason', 'SESSION_COMPUTERS_FULL');
	end if;
	v_environment := public.qorpera_profile_environment(p_profile_id);
	if v_environment is null or not exists (select 1 from public.qorpera_company_files as file
		where file.environment_id = v_environment and file.profile_id = p_profile_id and file.core = 'folder-v2') then
		raise exception 'Company is unavailable' using errcode = '42501'; end if;
	v_slug := btrim(left(v_surface.slug, 28), '-');
	if v_slug = '' then v_slug := 'app'; end if;
	v_name := v_slug || '-try';
	while exists (select 1 from public.qorpera_company_machines as machine
		where machine.profile_id = p_profile_id and machine.name = v_name and machine.removed_at is null) loop
		v_number := v_number + 1;
		if v_number > 999 then raise exception 'Computer name is unavailable' using errcode = '55000'; end if;
		v_name := v_slug || '-try-' || v_number;
	end loop;
	v_member := left(btrim(regexp_replace(coalesce(public.qorpera_review_member_name(p_profile_id, auth.uid()), ''),
		'[\x00-\x1f\x7f]+', ' ', 'g')), 120);
	if v_member = '' then v_member := 'a member'; end if;
	begin
		insert into public.qorpera_company_machines(id, profile_id, environment_id, name, purpose, started_by_staff_agent_id,
			started_by_run_id, started_by_receipt_id, requested_by_user_id, cpus, memory_bytes, disk_bytes, image, lifetime,
			desired_state, desired_by, notify_run_ids)
		values (extensions.gen_random_uuid(), p_profile_id, v_environment, v_name,
			left('Desktop computer to try ' || regexp_replace(v_surface.title, '[\x00-\x1f\x7f]+', ' ', 'g')
				|| ' from a coding session, started by ' || v_member || '.', 300),
			v_staff.staff_agent_id, null, null, auth.uid(), c_cpus, c_memory_gib * 1073741824, c_disk_gib * 1073741824,
			'standard', 'task', 'running', 'member', '{}'::uuid[])
		returning * into v_machine;
		v_admission := public.qorpera_admit_company_machine(v_machine.id);
		if v_admission ->> 'reason' in ('MACHINE_TOO_LARGE', 'MACHINES_UNAVAILABLE') then
			raise exception '%', v_admission ->> 'reason' using errcode = 'P0F10'; end if;
	exception when sqlstate 'P0F10' then
		return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'refused', 'reason', sqlerrm);
	end;
	insert into public.qorpera_surface_session_computers(surface_session_id, profile_id, machine_id, target,
		started_by_user_id, created_at, updated_at, ended_at)
	values (v_session.id, p_profile_id, v_machine.id, p_target, auth.uid(), v_now, v_now,
		case when v_session.state = 'completed' then v_now end)
	on conflict (surface_session_id) do update set machine_id = excluded.machine_id, target = excluded.target,
		started_by_user_id = excluded.started_by_user_id, created_at = excluded.created_at, updated_at = excluded.updated_at,
		ended_at = excluded.ended_at;
	select * into strict v_machine from public.qorpera_company_machines where id = v_machine.id;
	return jsonb_build_object('schema', 'qorpera.session-computer/v1', 'state', 'started', 'target', p_target,
		'staffAgentId', v_machine.started_by_staff_agent_id,
		'machine', jsonb_build_object('machineId', v_machine.id, 'name', v_machine.name,
			'state', public.qorpera_company_machine_state(v_machine)));
end
$$;
revoke all on function public.qorpera_member_start_session_computer(uuid, uuid, text)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_member_start_session_computer(uuid, uuid, text) to authenticated;

create function public.qorpera_member_stop_session_computer(p_profile_id uuid, p_surface_session_id uuid, p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_link public.qorpera_surface_session_computers%rowtype;
	v_machine public.qorpera_company_machines%rowtype;
begin
	if auth.uid() is null or p_profile_id is null or p_surface_session_id is null or p_action is null
		or p_action not in ('stop', 'delete') then
		raise exception 'Session computer stop is invalid' using errcode = '22023'; end if;
	if not public.qorpera_can_write_profile(p_profile_id) then
		raise exception 'Company is unavailable' using errcode = '42501'; end if;
	perform public.qorpera_assert_surface_member(p_profile_id, true);
	perform public.qorpera_folder_machine_fence(p_profile_id);
	perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || p_profile_id::text, 0));
	select * into v_link from public.qorpera_surface_session_computers
	where surface_session_id = p_surface_session_id and profile_id = p_profile_id;
	if v_link.machine_id is not null then
		select * into v_machine from public.qorpera_company_machines
		where id = v_link.machine_id and profile_id = p_profile_id and removed_at is null and desired_state <> 'deleted'
		for update;
	end if;
	if v_machine.id is null then
		return jsonb_build_object('schema', 'qorpera.session-computer-stop/v1', 'state', 'none'); end if;
	v_machine := public.qorpera_set_company_machine_desired(v_machine,
		case when p_action = 'stop' then 'stopped' else 'deleted' end, 'member');
	return jsonb_build_object('schema', 'qorpera.session-computer-stop/v1', 'state', 'ok',
		'machine', jsonb_build_object('machineId', v_machine.id, 'name', v_machine.name,
			'state', public.qorpera_company_machine_state(v_machine)));
end
$$;
revoke all on function public.qorpera_member_stop_session_computer(uuid, uuid, text)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_member_stop_session_computer(uuid, uuid, text) to authenticated;

create function public.qorpera_list_session_computer(p_profile_id uuid, p_surface_session_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_link public.qorpera_surface_session_computers%rowtype;
	v_machine public.qorpera_company_machines%rowtype;
	v_list jsonb;
begin
	if auth.uid() is null or p_profile_id is null or p_surface_session_id is null
		or not public.qorpera_can_read_profile(p_profile_id) then
		raise exception 'Company is unavailable' using errcode = '42501'; end if;
	if not exists (select 1 from public.qorpera_surface_sessions
		where id = p_surface_session_id and profile_id = p_profile_id) then
		raise exception 'Session is unavailable' using errcode = '42501'; end if;
	select * into v_link from public.qorpera_surface_session_computers
	where surface_session_id = p_surface_session_id and profile_id = p_profile_id;
	if v_link.machine_id is not null then
		select * into v_machine from public.qorpera_company_machines
		where id = v_link.machine_id and removed_at is null and desired_state <> 'deleted';
	end if;
	if v_machine.id is null then
		return jsonb_build_object('schema', 'qorpera.session-computer-list/v1', 'profileId', p_profile_id,
			'surfaceSessionId', p_surface_session_id, 'target', null, 'staffAgentId', null,
			'canWake', public.qorpera_can_write_profile(p_profile_id),
			'canTakeOver', public.qorpera_can_write_profile(p_profile_id), 'machines', '[]'::jsonb);
	end if;
	v_list := public.qorpera_list_session_computer_machine(p_profile_id, v_machine.started_by_staff_agent_id, v_machine.id);
	return v_list || jsonb_build_object('schema', 'qorpera.session-computer-list/v1',
		'surfaceSessionId', p_surface_session_id, 'target', v_link.target);
end
$$;
revoke all on function public.qorpera_list_session_computer(uuid, uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_list_session_computer(uuid, uuid) to authenticated;

create function public.qorpera_member_session_computer_open_begin(p_profile_id uuid, p_machine_id uuid,
	p_surface_session_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid := auth.uid();
	v_machine public.qorpera_company_machines%rowtype;
	v_link public.qorpera_surface_session_computers%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_site jsonb;
	v_answer jsonb;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null or p_profile_id is null or p_machine_id is null
		or p_surface_session_id is null then
		raise exception 'Machine desktop request is malformed' using errcode = '22023'; end if;
	if not public.qorpera_can_write_profile(p_profile_id) or public.qorpera_company_deleting(p_profile_id) then
		raise exception 'Machine desktop is unavailable' using errcode = '42501'; end if;
	perform public.qorpera_assert_surface_member(p_profile_id, true);
	perform public.qorpera_assert_surfaces_enabled();
	select machine.* into v_machine from public.qorpera_company_machines as machine
	where machine.id = p_machine_id and machine.profile_id = p_profile_id and machine.removed_at is null
	for no key update;
	if not found then
		raise exception 'Machine desktop is unavailable' using errcode = '42501'; end if;
	select * into v_link from public.qorpera_surface_session_computers
	where surface_session_id = p_surface_session_id and profile_id = p_profile_id and machine_id = v_machine.id;
	select * into v_session from public.qorpera_surface_sessions
	where id = p_surface_session_id and profile_id = p_profile_id and state <> 'discarded';
	if v_link.machine_id is null or v_session.id is null then
		return jsonb_build_object('schema', 'qorpera.member-machine-desktop-start/v1', 'state', 'refused',
			'reason', 'SESSION_COMPUTER_GONE'); end if;
	v_site := public.qorpera_session_computer_site(v_session, v_link.target);
	if v_site ->> 'state' = 'refused' then
		return jsonb_build_object('schema', 'qorpera.member-machine-desktop-start/v1', 'state', 'refused',
			'reason', v_site ->> 'reason'); end if;
	if coalesce(v_machine.desktop_member_until > clock_timestamp(), false)
		and v_machine.desktop_member_user_id is distinct from v_user then
		return jsonb_build_object('schema', 'qorpera.member-machine-desktop-start/v1', 'state', 'refused',
			'reason', 'DESKTOP_MEMBER_IN_CONTROL'); end if;
	v_answer := public.qorpera_member_machine_desktop_start_begin(p_profile_id, p_machine_id);
	if v_answer ->> 'state' = 'ok' then
		update public.qorpera_company_machine_desktop_starts set open_session_id = v_session.id,
			open_site_host = v_site ->> 'host', open_site_version_id = (v_site ->> 'versionId')::uuid,
			open_generation = v_machine.desktop_member_generation
		where id = (v_answer ->> 'startId')::uuid;
		update public.qorpera_company_machines set desktop_shared_user_id = v_user, desktop_shared_at = clock_timestamp()
		where id = v_machine.id;
	end if;
	return v_answer;
end
$$;
revoke all on function public.qorpera_member_session_computer_open_begin(uuid, uuid, uuid)
	from public, anon, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_member_session_computer_open_begin(uuid, uuid, uuid) to authenticated;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_member_machine_desktop_start_authority(uuid,text,text)'::regprocedure,
	array[$old$	-- The start runs: the disk's mark is decided again here, under this lock, as an action's read decides it (a root$old$,
	$new$	if v_start.open_session_id is not null then
		if not exists (select 1 from public.qorpera_surface_session_computers as link
				where link.surface_session_id = v_start.open_session_id and link.machine_id = v_machine.id) then
			return jsonb_build_object('schema', 'qorpera.member-machine-desktop-start-authority/v1', 'state', 'refused',
				'reason', 'SESSION_COMPUTER_GONE'); end if;
		if coalesce(v_machine.desktop_member_until > clock_timestamp(), false)
			and v_machine.desktop_member_user_id is distinct from v_start.user_id then
			return jsonb_build_object('schema', 'qorpera.member-machine-desktop-start-authority/v1', 'state', 'refused',
				'reason', 'DESKTOP_MEMBER_IN_CONTROL'); end if;
	end if;
	-- The start runs: the disk's mark is decided again here, under this lock, as an action's read decides it (a root$new$,
	$old$		|| case when v_start.open_path is not null then jsonb_build_object('open', v_start.open_path) else '{}'::jsonb end;$old$,
	$new$		|| case when v_start.open_path is not null then jsonb_build_object('open', v_start.open_path) else '{}'::jsonb end
		|| case when v_start.open_session_id is not null then jsonb_build_object('openSite', true) else '{}'::jsonb end;$new$
	]); end $$;

create function public.qorpera_member_session_computer_open_check(p_start_id uuid, p_placement_id uuid, p_boot_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_start public.qorpera_company_machine_desktop_starts%rowtype;
	v_machine public.qorpera_company_machines%rowtype;
	v_placement public.qorpera_company_machine_placements%rowtype;
	v_site public.qorpera_company_sites%rowtype;
	v_pass text;
	v_primary text;
begin
	if auth.role() is distinct from 'service_role' or p_start_id is null or p_placement_id is null or p_boot_id is null then
		raise exception 'Machine desktop request is malformed' using errcode = '22023'; end if;
	select start.* into v_start from public.qorpera_company_machine_desktop_starts as start where start.id = p_start_id;
	if not found then
		raise exception 'Machine desktop open is unavailable' using errcode = '42501'; end if;
	select machine.* into v_machine from public.qorpera_company_machines as machine
	where machine.id = v_start.machine_id and machine.removed_at is null
	for no key update;
	if not found then
		raise exception 'Machine desktop open is unavailable' using errcode = '42501'; end if;
	select start.* into v_start from public.qorpera_company_machine_desktop_starts as start where start.id = p_start_id;
	if not found or v_start.open_session_id is null or v_start.served_at is null or v_start.open_checked_at is not null
		or v_start.served_at < clock_timestamp() - interval '1 minute'
		or not exists (select 1 from public.qorpera_profile_members as member
			where member.profile_id = v_machine.profile_id and member.user_id = v_start.user_id
				and member.role::text in ('owner', 'admin', 'contributor'))
		or public.qorpera_company_deleting(v_machine.profile_id) then
		raise exception 'Machine desktop open is unavailable' using errcode = '42501'; end if;
	update public.qorpera_company_machine_desktop_starts set open_checked_at = clock_timestamp() where id = v_start.id;
	v_placement := public.qorpera_company_machine_placement(v_machine.id);
	if v_machine.desired_state <> 'running' or v_placement.id is distinct from p_placement_id
		or v_placement.running_at is null then
		return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'refused',
			'reason', 'MACHINE_NOT_RUNNING'); end if;
	if v_placement.boot_id is distinct from p_boot_id then
		return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'refused',
			'reason', 'MACHINE_BOOT_CHANGED'); end if;
	if (coalesce(v_machine.desktop_member_until > clock_timestamp(), false)
			and v_machine.desktop_member_user_id is distinct from v_start.user_id)
		or (v_machine.desktop_member_generation is distinct from v_start.open_generation
			and v_machine.desktop_member_user_id is distinct from v_start.user_id) then
		return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'refused',
			'reason', 'DESKTOP_MEMBER_IN_CONTROL'); end if;
	if not exists (select 1 from public.qorpera_surface_session_computers as link
			where link.surface_session_id = v_start.open_session_id and link.machine_id = v_machine.id) then
		return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'refused',
			'reason', 'SESSION_COMPUTER_GONE'); end if;
	select site.* into v_site from public.qorpera_company_sites as site
	join public.qorpera_surfaces as surface on surface.site_id = site.id
	join public.qorpera_surface_sessions as session on session.surface_id = surface.id
	where session.id = v_start.open_session_id and site.profile_id = v_machine.profile_id and site.taken_down_at is null
		and v_start.open_site_host in (site.slug || '.' || public.qorpera_site_preview_domain(),
			public.qorpera_surface_preview_slot_host(site.slug, 0));
	if v_site.id is null then
		return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'refused',
			'reason', 'SITE_UNAVAILABLE'); end if;
	v_pass := public.qorpera_surface_mint_preview_pass(v_site.id, v_start.user_id, v_start.open_site_host,
		v_start.open_site_version_id);
	if v_start.open_site_version_id is null
		and coalesce((select settings.enabled and settings.domains_enabled from public.qorpera_site_settings as settings), false) then
		select domain.hostname into v_primary from public.qorpera_company_site_domains as domain
		where domain.site_id = v_site.id and domain.is_primary and domain.status in ('dns_verified', 'tls_active');
	end if;
	return jsonb_build_object('schema', 'qorpera.member-session-computer-open-check/v1', 'state', 'ok',
		'url', 'https://' || coalesce(v_primary, v_start.open_site_host) || '/',
		'door', 'https://' || v_start.open_site_host || '/', 'pass', v_pass);
end
$$;
revoke all on function public.qorpera_member_session_computer_open_check(uuid, uuid, uuid)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_member_session_computer_open_check(uuid, uuid, uuid) to service_role;

create function public.qorpera_surface_session_computer_ended() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
	v_link public.qorpera_surface_session_computers%rowtype;
	v_machine public.qorpera_company_machines%rowtype;
	v_ended boolean := new.state in ('discarded', 'completed');
begin
	perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || new.profile_id::text, 0));
	select * into v_link from public.qorpera_surface_session_computers where surface_session_id = new.id for update;
	if v_link.machine_id is null then return null; end if;
	update public.qorpera_surface_session_computers
	set ended_at = case when v_ended then coalesce(ended_at, clock_timestamp()) end
	where surface_session_id = new.id;
	if v_ended then
		select * into v_machine from public.qorpera_company_machines
		where id = v_link.machine_id and removed_at is null and desired_state = 'running' for update;
		if v_machine.id is not null then
			perform public.qorpera_set_company_machine_desired(v_machine, 'stopped', 'kernel');
		end if;
	end if;
	return null;
end
$$;
revoke all on function public.qorpera_surface_session_computer_ended()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_session_computer_ended
	after update of state on public.qorpera_surface_sessions
	for each row when (old.state is distinct from new.state
		and (new.state in ('discarded', 'completed') or old.state in ('discarded', 'completed')))
	execute function public.qorpera_surface_session_computer_ended();

create function public.qorpera_surface_session_computer_deleting() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	if exists (select 1 from public.qorpera_surface_session_computers where surface_session_id = old.id)
		and not public.qorpera_company_deleting(old.profile_id) then
		perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || old.profile_id::text, 0));
	end if;
	return old;
end
$$;
revoke all on function public.qorpera_surface_session_computer_deleting()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_session_computer_deleting
	before delete on public.qorpera_surface_sessions
	for each row execute function public.qorpera_surface_session_computer_deleting();

create function public.qorpera_surface_session_computer_unlinked() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_machine public.qorpera_company_machines%rowtype;
begin
	if public.qorpera_company_deleting(old.profile_id) or not exists (select 1 from public.qorpera_company_machines
		where id = old.machine_id and removed_at is null and desired_state <> 'deleted') then return null; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || old.profile_id::text, 0));
	select * into v_machine from public.qorpera_company_machines
	where id = old.machine_id and removed_at is null and desired_state <> 'deleted' for update;
	if v_machine.id is not null then
		perform public.qorpera_set_company_machine_desired(v_machine, 'deleted', 'kernel');
	end if;
	return null;
end
$$;
revoke all on function public.qorpera_surface_session_computer_unlinked()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_surface_session_computer_unlinked
	after delete on public.qorpera_surface_session_computers
	for each row execute function public.qorpera_surface_session_computer_unlinked();

create function public.qorpera_session_computer_sweep(p_limit integer default 50)
returns integer language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_candidate record; v_machine public.qorpera_company_machines%rowtype; v_done integer := 0;
begin
	for v_candidate in select link.surface_session_id, link.machine_id, link.profile_id
		from public.qorpera_surface_session_computers as link
		join public.qorpera_company_machines as machine on machine.id = link.machine_id
		where link.ended_at is not null and greatest(link.ended_at, machine.last_used_at) < clock_timestamp() - interval '24 hours'
			and machine.removed_at is null and machine.desired_state = 'stopped'
			and not public.qorpera_company_deleting(link.profile_id)
		order by link.ended_at limit greatest(coalesce(p_limit, 50), 0)
	loop
		begin
			perform pg_advisory_xact_lock(hashtextextended('qorpera.company-machines:' || v_candidate.profile_id::text, 0));
			select machine.* into v_machine from public.qorpera_company_machines as machine
			join public.qorpera_surface_session_computers as link on link.machine_id = machine.id
			where machine.id = v_candidate.machine_id and machine.removed_at is null and machine.desired_state = 'stopped'
				and link.ended_at is not null
				and greatest(link.ended_at, machine.last_used_at) < clock_timestamp() - interval '24 hours'
			for update of machine skip locked;
			if v_machine.id is not null then
				perform public.qorpera_set_company_machine_desired(v_machine, 'deleted', 'kernel');
				v_done := v_done + 1;
			end if;
		exception when others then
			raise warning 'Session computer sweep left machine % for later: %', v_candidate.machine_id, sqlerrm;
		end;
	end loop;
	return v_done;
end $$;

create function public.qorpera_schedule_session_computer_sweep()
returns jsonb language plpgsql set search_path = '' as $$
declare v_step bigint; v_clean bigint;
begin
	if to_regnamespace('cron') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
		raise notice 'The session computer sweep was not scheduled: pg_cron is not installed here';
		return jsonb_build_object('schema', 'qorpera.session-computer-sweep-schedule/v1', 'scheduled', false);
	end if;
	begin
		v_step := cron.schedule('qorpera-session-computer-sweep', '*/10 * * * *',
			'select public.qorpera_session_computer_sweep()');
		v_clean := cron.schedule('qorpera-session-computer-sweep-log', '37 3 * * *',
			$q$delete from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'qorpera-session-computer-sweep')
				and end_time < now() - interval '1 day'$q$);
	exception when others then
		raise warning 'The session computer sweep was not scheduled (%): % may not use pg_cron', sqlerrm, current_user;
		return jsonb_build_object('schema', 'qorpera.session-computer-sweep-schedule/v1', 'scheduled', false);
	end;
	return jsonb_build_object('schema', 'qorpera.session-computer-sweep-schedule/v1', 'scheduled', true,
		'jobs', jsonb_build_array(v_step, v_clean));
end $$;
revoke all on function public.qorpera_session_computer_sweep(integer), public.qorpera_schedule_session_computer_sweep()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
select public.qorpera_schedule_session_computer_sweep();

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_member_manage_company_machine(uuid,uuid,text)'::regprocedure,
	array[$old$		if v_machine.desired_state = 'deleted' then raise exception 'Machine is being deleted' using errcode = '55000'; end if;$old$,
	$new$		if v_machine.desired_state = 'deleted' then raise exception 'Machine is being deleted' using errcode = '55000'; end if;
		if public.qorpera_session_computer_wake_full(v_machine) then
			raise exception 'SESSION_COMPUTERS_FULL' using errcode = '55000'; end if;$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_native_machine_start(jsonb,text,text,uuid,text)'::regprocedure,
	array[$old$		if v_machine.desired_state = 'deleted' then raise exception 'MACHINE_DELETING: % is being deleted', v_machine.name using errcode = 'P0F10'; end if;$old$,
	$new$		if v_machine.desired_state = 'deleted' then raise exception 'MACHINE_DELETING: % is being deleted', v_machine.name using errcode = 'P0F10'; end if;
		if public.qorpera_session_computer_wake_full(v_machine) then
			raise exception 'SESSION_COMPUTERS_FULL: % is an interface session''s computer, and the company already has % of those running',
				v_machine.name, public.qorpera_session_computers_per_company() using errcode = 'P0F10'; end if;$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_claude_worker_on_home(public.qorpera_company_machines,uuid,uuid)'::regprocedure,
	array[$old$	select coalesce(p_machine.started_by_staff_agent_id = p_staff_agent_id$old$,
	$new$	select not exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = p_machine.id)
		and coalesce(p_machine.started_by_staff_agent_id = p_staff_agent_id$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_folder_home_shared(public.qorpera_company_machines,uuid,uuid,uuid)'::regprocedure,
	array[$old$	select coalesce(p_machine.started_by_staff_agent_id = p_staff_agent_id$old$,
	$new$	select not exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = p_machine.id)
		and coalesce(p_machine.started_by_staff_agent_id = p_staff_agent_id$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_company_machine_takeable(public.qorpera_company_machines,jsonb,jsonb,text)'::regprocedure,
	array[$old$and p_machine.removed_at is null and p_machine.desired_state <> 'deleted' and p_machine.lifetime = 'task'$old$,
	$new$and p_machine.removed_at is null and p_machine.desired_state <> 'deleted' and p_machine.lifetime = 'task'
		and not exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = p_machine.id)$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_member_start_agent_computer(uuid,uuid)'::regprocedure,
	array[$old$		and machine.cpus >= c_cpus and machine.memory_bytes >= c_memory_gib * 1073741824$old$,
	$new$		and machine.cpus >= c_cpus and machine.memory_bytes >= c_memory_gib * 1073741824
		and not exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = machine.id)$new$,
	$old$			and machine.started_by_run_id is null and machine.created_at > v_now - interval '1 minute') then$old$,
	$new$			and machine.started_by_run_id is null and machine.created_at > v_now - interval '1 minute'
			and not exists (select 1 from public.qorpera_surface_session_computers as link where link.machine_id = machine.id)) then$new$
	]); end $$;

do $$ begin execute pg_temp.session_desktop_machine_patched(
	'public.qorpera_list_agent_machines(uuid,uuid)'::regprocedure,
	array[$old$select jsonb_agg(jsonb_build_object($old$,
	$new$select jsonb_agg(coalesce((select jsonb_build_object('surfaceSessionId', link.surface_session_id)
				from public.qorpera_surface_session_computers as link where link.machine_id = listed.id), '{}'::jsonb)
				|| jsonb_build_object($new$
	]); end $$;

do $$
declare v_definition text := pg_get_functiondef('public.qorpera_list_agent_machines(uuid,uuid)'::regprocedure);
	v_pairs text[] := array[
		'FUNCTION public.qorpera_list_agent_machines(p_profile_id uuid, p_staff_agent_id uuid)',
		'FUNCTION public.qorpera_list_session_computer_machine(p_profile_id uuid, p_staff_agent_id uuid, p_machine_id uuid)',
		'and (machine.started_by_staff_agent_id = p_staff_agent_id or machine.screen_staff_agent_id = p_staff_agent_id)',
		'and machine.id = p_machine_id'];
	v_index integer;
begin
	for v_index in 1 .. cardinality(v_pairs) by 2 loop
		if (length(v_definition) - length(replace(v_definition, v_pairs[v_index], ''))) / length(v_pairs[v_index]) <> 1 then
			raise exception '20260930961000 anchor differs in the session list: %', v_pairs[v_index]; end if;
		v_definition := replace(v_definition, v_pairs[v_index], v_pairs[v_index + 1]);
	end loop;
	execute v_definition;
end $$;
revoke all on function public.qorpera_list_session_computer_machine(uuid, uuid, uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$ declare v_owner name; begin
	foreach v_owner in array array(select distinct pg_get_userbyid(proowner) from pg_proc where oid in (
		'public.qorpera_member_machine_desktop_start_authority(uuid,text,text)'::regprocedure,
		'public.qorpera_member_start_agent_computer(uuid,uuid)'::regprocedure,
		'public.qorpera_list_agent_machines(uuid,uuid)'::regprocedure,
		'public.qorpera_member_manage_company_machine(uuid,uuid,text)'::regprocedure,
		'public.qorpera_native_machine_start(jsonb,text,text,uuid,text)'::regprocedure,
		'public.qorpera_company_machine_takeable(public.qorpera_company_machines,jsonb,jsonb,text)'::regprocedure,
		'public.qorpera_claude_worker_on_home(public.qorpera_company_machines,uuid,uuid)'::regprocedure,
		'public.qorpera_folder_home_shared(public.qorpera_company_machines,uuid,uuid,uuid)'::regprocedure)) loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception 'A function 20260930961000 patches has an API owner'; end if;
		if v_owner is distinct from current_user then
			execute format('grant select on table public.qorpera_surface_session_computers to %I', v_owner);
			execute format('grant execute on function public.qorpera_session_computer_wake_full(public.qorpera_company_machines), '
				'public.qorpera_session_computers_full(uuid), public.qorpera_session_computers_per_company() to %I', v_owner);
		end if;
	end loop;
end $$;

do $guard$
declare v_source text := (select prosrc from pg_proc
	where oid = 'public.qorpera_member_machine_desktop_start_authority(uuid,text,text)'::regprocedure);
begin
	if strpos(v_source, 'openSite') = 0 or strpos(v_source, 'SESSION_COMPUTER_GONE') = 0
		or strpos(v_source, '20260930714000') = 0 or strpos(v_source, '20260930758000') = 0 then
		raise exception '20260930961000: the executor''s read is not as patched'; end if;
end $guard$;

drop function pg_temp.session_desktop_machine_patched(regprocedure, text[]);
