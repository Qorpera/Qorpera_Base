do $$
begin
	if to_regprocedure('public.qorpera_threads_letters(uuid,integer)') is null or to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001544000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_threads_mail_routines(uuid)') is not null then
		raise exception '20261001544000_who_has_a_letter is already applied' using errcode = '55000'; end if;
end $$;

create function public.qorpera_routine_ran_out(p_routine public.qorpera_cloud_routines, p_at timestamptz)
returns text language sql stable security definer set search_path = '' as $$
	select case when p_routine.expires_at is not null and p_at >= p_routine.expires_at then 'expired'
		when p_routine.max_occurrences is not null and public.qorpera_routine_occurrence_count(p_routine.id) >= p_routine.max_occurrences then 'used_up' end
$$;

create function public.qorpera_event_listener_stopped(p_cursor public.qorpera_event_listener_cursors, p_at timestamptz)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_routine public.qorpera_cloud_routines%rowtype; v_version public.qorpera_cloud_routine_versions%rowtype; v_trigger jsonb;
begin
	select routine.* into v_routine from public.qorpera_cloud_routines as routine where routine.id = p_cursor.routine_id;
	select version.* into v_version from public.qorpera_cloud_routine_versions as version where version.routine_id = p_cursor.routine_id and version.version = p_cursor.routine_version;
	select item.value into v_trigger from jsonb_array_elements(v_version.triggers) as item(value) where item.value ->> 'id' = p_cursor.trigger_id limit 1;
	if not p_cursor.active or v_routine.status is distinct from 'active' or v_routine.current_version is distinct from p_cursor.routine_version or v_routine.folder_path is null
		or not coalesce(public.qorpera_cloud_routine_trigger_valid(v_trigger), false) then return 'routine'; end if;
	if not exists (select 1 from public.qorpera_event_hooks as hook where hook.id = p_cursor.hook_id and hook.status <> 'removed') then return 'hook'; end if;
	if not exists (select 1 from public.qorpera_profile_staff as staff where staff.profile_id = v_routine.profile_id and staff.staff_agent_id = v_version.staff_agent_id and staff.employment_status = 'active') then return 'agent'; end if;
	if not exists (select 1 from public.qorpera_profile_members as member where member.profile_id = v_routine.profile_id and member.user_id = v_version.created_by_user_id) then return 'member'; end if;
	if coalesce(v_trigger ->> 'replyPolicy', 'required') = 'required'
		and public.qorpera_folder_wake_public_session(v_routine.profile_id, p_cursor.environment_id, v_version.staff_agent_id, v_version.created_by_user_id) is null then return 'conversation'; end if;
	return public.qorpera_routine_ran_out(v_routine, p_at);
end $$;
comment on function public.qorpera_event_listener_stopped(public.qorpera_event_listener_cursors, timestamptz) is
	'20261001544000: why an event that came at this time wakes nobody through this listener, or null when it wakes its routine. The step that makes the wakes asks it too.';

do $do$
declare v_definition text := pg_catalog.pg_get_functiondef('public.qorpera_event_listener_waiting(public.qorpera_event_listener_cursors,jsonb,integer)'::regprocedure); v_i integer;
	v_patches constant text[][] := array[
		array['qorpera_event_listener_waiting(p_cursor qorpera_event_listener_cursors, p_only jsonb, p_limit integer)', 'qorpera_event_listener_waiting_of(p_cursor qorpera_event_listener_cursors, p_only jsonb, p_limit integer, p_delivery_id uuid)'],
		array['where delivery.hook_id = $1 and', 'where delivery.hook_id = $1 and ($9::uuid is null or delivery.id = $9) and'],
		array['p_limit, v_window;', 'p_limit, v_window, p_delivery_id;']];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]) <> 1 then raise exception '20261001544000: qorpera_event_listener_waiting has changed (%)', v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;
create or replace function public.qorpera_event_listener_waiting(p_cursor public.qorpera_event_listener_cursors, p_only jsonb, p_limit integer)
returns setof public.qorpera_event_deliveries language sql security definer set search_path = '' as $$
	select waiting.* from public.qorpera_event_listener_waiting_of(p_cursor, p_only, p_limit, null) as waiting
$$;
create function public.qorpera_event_listener_only(p_cursor public.qorpera_event_listener_cursors)
returns jsonb language sql stable security definer set search_path = '' as $$
	select item.value -> 'only' from public.qorpera_cloud_routine_versions as version, jsonb_array_elements(version.triggers) as item(value)
	where version.routine_id = p_cursor.routine_id and version.version = p_cursor.routine_version and item.value ->> 'id' = p_cursor.trigger_id limit 1
$$;

create function public.qorpera_threads_mail_routines(p_profile_id uuid)
returns table (agent text, routine text, mailbox text, since timestamptz) language sql stable security definer set search_path = '' as $$
	select staff.display_name, version.title, public.qorpera_threads_mailbox(mailbox), listener.activated_at
	from public.qorpera_event_listener_cursors as listener
	join public.qorpera_cloud_routine_versions as version on version.routine_id = listener.routine_id and version.version = listener.routine_version
	join public.qorpera_company_mailboxes as mailbox on mailbox.hook_id = listener.hook_id and mailbox.removed_at is null
	join public.qorpera_profile_staff as staff on staff.profile_id = mailbox.profile_id and staff.staff_agent_id = version.staff_agent_id
	where mailbox.profile_id = p_profile_id and listener.active and public.qorpera_event_listener_stopped(listener, clock_timestamp()) is null
		and coalesce(public.qorpera_event_listener_only(listener) ? 'mail.received', true) order by listener.activated_at, 1, 2, 3
$$;
comment on function public.qorpera_threads_mail_routines(uuid) is
	'20261001544000: the routines that a letter wakes now, with their agent and mailbox, for whoever switches threads on in this company. They go on beside the threads and get every letter.';

-- WHY: who took a letter has it, also when the routine has been changed or switched off since; and one whose run broke off has it no more, because nobody is woken by it again.
create function public.qorpera_threads_letter_has(p_letter public.qorpera_mail_received)
returns jsonb language sql stable security definer set search_path = '' as $$
	with took as (
		select taken.routine_id, wake.routine_version as version, wake.status in ('queued', 'materialized', 'completed') as holds, taken.taken_at as at from public.qorpera_event_wake_deliveries as taken
		join public.qorpera_wake_occurrences as wake on wake.id = taken.occurrence_id where taken.delivery_id = p_letter.delivery_id
	), would as (
		select listener.routine_id, listener.routine_version as version, listener.activated_at as at from public.qorpera_company_mailboxes as mailbox join public.qorpera_event_listener_cursors as listener on listener.hook_id = mailbox.hook_id and listener.active
		where mailbox.id = p_letter.mailbox_id and public.qorpera_event_listener_stopped(listener, p_letter.received_at) is null
			and exists (select 1 from public.qorpera_event_listener_waiting_of(listener, public.qorpera_event_listener_only(listener), 1, p_letter.delivery_id))
	)
	select jsonb_build_object('agent', staff.display_name, 'routine', version.title)
	from (select took.routine_id, took.version, took.at, 1 as place from took where took.holds union all select would.routine_id, would.version, would.at, 2 from would) as has
	join public.qorpera_cloud_routine_versions as version on version.routine_id = has.routine_id and version.version = has.version
	join public.qorpera_profile_staff as staff on staff.profile_id = p_letter.profile_id and staff.staff_agent_id = version.staff_agent_id
	order by has.place, has.at, has.routine_id limit 1
$$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_threads_letters(uuid,integer)', $patch$'No subject'), 200) as subject
$patch$, $patch$'No subject'), 200) as subject, public.qorpera_threads_letter_has(letter) as has
$patch$],
	array['public.qorpera_threads_letters(uuid,integer)', $patch$'subject', late.subject) order by$patch$, $patch$'subject', late.subject, 'hasIt', late.has) order by$patch$],
	array['public.qorpera_folder_event_wakes_company(uuid,integer)', $patch$			if v_routine.status is distinct from 'active' or v_routine.current_version is distinct from v_cursor.routine_version
				or v_routine.folder_path is null
				or not exists (select 1 from public.qorpera_event_hooks where id = v_cursor.hook_id and status <> 'removed')
				or not exists (select 1 from public.qorpera_profile_staff where profile_id = v_profile
					and staff_agent_id = (v_listener.l ->> 'staff')::uuid and employment_status = 'active')
				or public$patch$, $patch$			if public.qorpera_event_listener_stopped(v_cursor, clock_timestamp()) in ('routine', 'hook', 'agent')
				or public$patch$],
	array['public.qorpera_folder_event_wakes_company(uuid,integer)', $patch$			if (coalesce(v_listener.l -> 'trigger' ->> 'replyPolicy', 'required') = 'required' and v_session is null)
				or not exists (select 1 from public.qorpera_profile_members where profile_id = v_profile
					and user_id = (v_listener.l ->> 'requester')::uuid) then$patch$, $patch$			if public.qorpera_event_listener_stopped(v_cursor, v_first.received_at) in ('member', 'conversation') then$patch$],
	array['public.qorpera_routine_occurrence_lifecycle()', $patch$	if v_routine.expires_at is not null and new.scheduled_for >= v_routine.expires_at then$patch$, $patch$	if public.qorpera_routine_ran_out(v_routine, new.scheduled_for) = 'expired' then$patch$],
	array['public.qorpera_routine_occurrence_lifecycle()', $patch$	if v_routine.max_occurrences is not null
		and public.qorpera_routine_occurrence_count(new.routine_id) >= v_routine.max_occurrences then$patch$, $patch$	if public.qorpera_routine_ran_out(v_routine, new.scheduled_for) = 'used_up' then$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001544000: % has changed (% places for %)', v_patches[v_i][1], v_count, v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_threads_mail_routines(uuid), public.qorpera_threads_letter_has(public.qorpera_mail_received), public.qorpera_routine_ran_out(public.qorpera_cloud_routines, timestamptz),
	public.qorpera_event_listener_stopped(public.qorpera_event_listener_cursors, timestamptz), public.qorpera_event_listener_only(public.qorpera_event_listener_cursors),
	public.qorpera_event_listener_waiting_of(public.qorpera_event_listener_cursors, jsonb, integer, uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
