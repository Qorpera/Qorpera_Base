do $$
begin
	if to_regprocedure('public.qorpera_threads_letters(uuid,integer)') is null or to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001544000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_threads_mail_routines(uuid)') is not null then
		raise exception '20261001544000_who_has_a_letter is already applied' using errcode = '55000'; end if;
end $$;

create function public.qorpera_threads_mail_routines(p_profile_id uuid)
returns table (agent text, routine text, mailbox text, since timestamptz) language sql stable security definer set search_path = '' as $$
	select staff.display_name, version.title, public.qorpera_threads_mailbox(mailbox), listener.activated_at
	from public.qorpera_event_listener_cursors as listener
	join public.qorpera_cloud_routines as routine on routine.id = listener.routine_id and routine.current_version = listener.routine_version and routine.status = 'active'
	join public.qorpera_cloud_routine_versions as version on version.routine_id = routine.id and version.version = routine.current_version
	join public.qorpera_company_mailboxes as mailbox on mailbox.hook_id = listener.hook_id and mailbox.removed_at is null
	join public.qorpera_profile_staff as staff on staff.profile_id = routine.profile_id and staff.staff_agent_id = version.staff_agent_id and staff.employment_status = 'active'
	where routine.profile_id = p_profile_id and listener.active order by listener.activated_at, 1, 2, 3
$$;
comment on function public.qorpera_threads_mail_routines(uuid) is
	'20261001544000: the routines that are woken by a letter, with their agent and mailbox, for whoever switches threads on in this company. They go on beside the threads and get every letter.';

do $do$
declare v_definition text := pg_catalog.pg_get_functiondef('public.qorpera_threads_letters(uuid,integer)'::regprocedure); v_i integer;
	v_patches constant text[][] := array[
		array[$patch$'subject', late.subject) order by$patch$, $patch$'subject', late.subject, 'hasIt', (select jsonb_build_object('agent', listed.agent, 'routine', listed.routine)
			from public.qorpera_threads_mail_routines(p_profile_id) as listed where listed.mailbox = late.mailbox order by listed.since limit 1)) order by$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if (length(v_definition) - length(replace(v_definition, v_patches[v_i][1], ''))) / length(v_patches[v_i][1]) <> 1 then raise exception '20261001544000: qorpera_threads_letters has changed'; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $do$;

revoke all on function public.qorpera_threads_mail_routines(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
