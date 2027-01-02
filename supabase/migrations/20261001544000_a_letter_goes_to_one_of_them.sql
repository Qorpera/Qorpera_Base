do $$
begin
	if to_regprocedure('public.qorpera_threads_letters(uuid,integer)') is null or to_regprocedure('public.qorpera_thread_mails(public.qorpera_threads)') is null then
		raise exception '20261001544000 stands on 20261001538000_a_threads_letters' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_threads_letter(public.qorpera_mail_received,timestamptz)') is not null then
		raise exception '20261001544000_a_letter_goes_to_one_of_them is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: a round is told of the eight newest letters from outside. One that fell out of them, or that no round took up within an hour, has reached no thread,
-- and a routine that answered such letters before must not stay silent for a thread that never heard of it.
create function public.qorpera_threads_letter(p_letter public.qorpera_mail_received, p_at timestamptz)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_told timestamptz; v_newer integer;
begin
	if not exists (select 1 from public.qorpera_threads as thread where thread.profile_id = p_letter.profile_id) then return null; end if;
	if p_letter.automated is true or public.qorpera_threads_insider(p_letter.profile_id, p_letter.from_address) then return null; end if;
	select min(round.started_at) into v_told from public.qorpera_threads as thread join public.qorpera_thread_rounds as round on round.thread_id = thread.id
	where thread.profile_id = p_letter.profile_id and round.began and round.started_at > p_letter.received_at;
	if v_told is null and (p_letter.received_at <= p_at - interval '1 hour' or not public.qorpera_threads_on(p_letter.profile_id)
		or not exists (select 1 from public.qorpera_threads as thread where thread.profile_id = p_letter.profile_id and thread.state = 'at_work')) then return null; end if;
	select count(*) into v_newer from public.qorpera_mail_received as later where later.profile_id = p_letter.profile_id and later.automated is not true
		and later.received_at > p_letter.received_at and later.received_at <= coalesce(v_told, p_at) and not public.qorpera_threads_insider(later.profile_id, later.from_address);
	return case when v_newer >= 8 then null when v_told is not null then 'told' else 'held' end;
end $$;
comment on function public.qorpera_threads_letter(public.qorpera_mail_received, timestamptz) is
	'20261001544000: told when a round of a thread was told of this letter, held while the next one will be, and null when no thread gets it. Only what is null goes to a mail routine.';

create function public.qorpera_event_listener_held(p_cursor public.qorpera_event_listener_cursors)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select min(delivery.verified_at) from public.qorpera_event_deliveries as delivery join public.qorpera_mail_received as letter on letter.delivery_id = delivery.id
	where delivery.hook_id = p_cursor.hook_id and delivery.status = 'verified' and delivery.verified_at >= p_cursor.taken_before and letter.received_at > clock_timestamp() - interval '61 minutes'
		and public.qorpera_threads_letter(letter, clock_timestamp()) = 'held'
$$;

create function public.qorpera_threads_mail_routines(p_profile_id uuid)
returns table (agent text, routine text, mailbox text, since timestamptz) language sql stable security definer set search_path = '' as $$
	select staff.display_name, version.title, public.qorpera_threads_mailbox(mailbox), listener.activated_at
	from public.qorpera_event_listener_cursors as listener
	join public.qorpera_cloud_routines as routine on routine.id = listener.routine_id and routine.current_version = listener.routine_version and routine.status = 'active'
	join public.qorpera_cloud_routine_versions as version on version.routine_id = routine.id and version.version = routine.current_version
	join public.qorpera_company_mailboxes as mailbox on mailbox.hook_id = listener.hook_id and mailbox.removed_at is null
	join public.qorpera_profile_staff as staff on staff.profile_id = routine.profile_id and staff.staff_agent_id = version.staff_agent_id and staff.employment_status = 'active'
	where routine.profile_id = p_profile_id and listener.active order by 1, 2, 3
$$;
comment on function public.qorpera_threads_mail_routines(uuid) is
	'20261001544000: the routines that are woken by a letter today, for whoever switches threads on in this company. With threads on they get no letter that a thread gets.';

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_event_listener_waiting(public.qorpera_event_listener_cursors,jsonb,integer)', $patch$received.profile_id, received.environment_id, received.from_address)))$patch$,
		$patch$received.profile_id, received.environment_id, received.from_address)
						or public.qorpera_threads_letter(received, clock_timestamp()) is not null))$patch$],
	array['public.qorpera_folder_event_wakes_company(uuid,integer)', $patch$greatest(taken_before, clock_timestamp() - interval '1 minute')$patch$,
		$patch$greatest(taken_before, least(clock_timestamp() - interval '1 minute', public.qorpera_event_listener_held(v_cursor)))$patch$],
	array['public.qorpera_event_wake_payload(public.qorpera_wake_occurrences,integer)', $patch$		select verified_at into v_next from public.qorpera_event_listener_waiting(v_cursor, v_trigger -> 'only', 1);$patch$,
		$patch$		select least((select waiting.verified_at from public.qorpera_event_listener_waiting(v_cursor, v_trigger -> 'only', 1) as waiting), public.qorpera_event_listener_held(v_cursor)) into v_next;$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001544000: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_threads_letter(public.qorpera_mail_received, timestamptz), public.qorpera_event_listener_held(public.qorpera_event_listener_cursors), public.qorpera_threads_mail_routines(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
