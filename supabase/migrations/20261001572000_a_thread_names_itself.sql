alter table public.qorpera_threads add column name_from text not null default 'goal' check (name_from in ('goal', 'agent', 'member')), add column name_asked_in integer;
comment on column public.qorpera_threads.name_from is
	'20261001572000: who gave the thread its name. goal: nobody did, and it is the first words of its goal. An agent gives itself one once, and never over a member''s.';

create function public.qorpera_thread_goal_name(p_goal text)
returns text language sql immutable set search_path = '' as $$
	select case when char_length(p_goal) <= 60 then p_goal else left(regexp_replace(left(p_goal, 59), '\s+\S*$', ''), 59) || '…' end
$$;
update public.qorpera_threads set name_from = 'member' where name is distinct from public.qorpera_thread_goal_name(goal);

create function public.qorpera_thread_plain_name(p_name text)
returns text language sql immutable set search_path = '' as $$
	select regexp_replace(normalize(p_name, NFC), '[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffc]', '', 'g')
$$;

create function public.qorpera_thread_name_refused(p_thread public.qorpera_threads, p_name text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case
		when p_name !~ '^[A-Za-zÀ-ÖØ-öø-ɏ][A-Za-zÀ-ÖØ-öø-ɏ0-9&''’+,-]*( [A-Za-zÀ-ÖØ-öø-ɏ0-9&''’+,-]+){0,2}$' collate "C" or char_length(p_name) > 40 then
			public.qorpera_thread_refuses('not_allowed', 'A name is two or three words in the language of the company, at most 40 characters, for what you take care of and not for how. Letters, no address and no quotation marks. For example: Bookings and repairs.')
		when exists (select 1 from public.qorpera_threads as other where other.profile_id = p_thread.profile_id and other.id <> p_thread.id and other.state <> 'ended' and public.qorpera_same_words(other.name, p_name)) then
			public.qorpera_thread_refuses('taken', 'Another thread is called that already. Take a name that says what you take care of and it does not.')
		when public.qorpera_same_words(p_name, any_name.it) then public.qorpera_thread_refuses('taken', 'Somebody is called that. A name is for the work, and nobody may take you for somebody else.') end
	from (select (select known.it from (
			select 'Qorpera' as it union all select 'Claude' union all select 'Co-Founder' union all select 'Cofounder' union all select 'Admin' union all select 'Support'
			union all select member.display_name from public.qorpera_profile_members as member where member.profile_id = p_thread.profile_id
			union all select split_part(btrim(member.display_name), ' ', 1) from public.qorpera_profile_members as member where member.profile_id = p_thread.profile_id
			union all select staff.display_name from public.qorpera_profile_staff as staff where staff.profile_id = p_thread.profile_id) as known
		where nullif(btrim(known.it), '') is not null and public.qorpera_same_words(known.it, p_name) limit 1) as it) as any_name
$$;

create function public.qorpera_thread_names_itself(p_binding jsonb, p_name text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread public.qorpera_threads%rowtype := public.qorpera_thread_of_turn(p_binding);
	v_name constant text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
	v_refused jsonb;
begin
	perform public.qorpera_threads_held(v_thread.profile_id, v_thread.id);
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = v_thread.id;
	if v_thread.name_from <> 'goal' then
		if v_thread.name_from = 'agent' and v_thread.name = v_name then return jsonb_build_object('name', v_thread.name); end if;
		return public.qorpera_thread_refuses('not_allowed', format('You are called %s. Only a member changes that.', v_thread.name)); end if;
	v_refused := public.qorpera_thread_name_refused(v_thread, v_name);
	if v_refused is not null then return v_refused; end if;
	update public.qorpera_threads set name = v_name, name_from = 'agent', changed_at = clock_timestamp() where id = v_thread.id;
	return jsonb_build_object('name', v_name);
end $$;
comment on function public.qorpera_thread_names_itself(jsonb, text) is
	'20261001572000: an agent gives itself a name, once, as long as it has none of its own. A member''s is never written over.';

create function public.qorpera_thread_name_wanted(p_thread public.qorpera_threads, p_round integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
	if p_thread.name_from <> 'goal' then return false; end if;
	-- WHY: it is asked in one round and not again. A round that never began did not ask anybody.
	update public.qorpera_threads as thread set name_asked_in = p_round where thread.id = p_thread.id and thread.name_from = 'goal' and thread.name_asked_in is distinct from p_round
		and not exists (select 1 from public.qorpera_thread_rounds as round where round.thread_id = thread.id and round.number = thread.name_asked_in and round.began);
	return exists (select 1 from public.qorpera_threads as thread where thread.id = p_thread.id and thread.name_from = 'goal' and thread.name_asked_in = p_round);
end $$;

insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_thread_names_itself', 'binding');

do $do$
declare
	v_begins constant text := 'public.qorpera_thread_begins(uuid,uuid,text,text,text,uuid)';
	v_changes constant text := 'public.qorpera_change_thread(uuid,jsonb)';
	v_patches constant text[][] := array[
		array[v_begins, $patch$public.qorpera_thread_line(p_name, 'name', 60, false)$patch$, $patch$public.qorpera_thread_line(public.qorpera_thread_plain_name(p_name), 'name', 60, false)$patch$],
		array[v_begins, $patch$	v_name := coalesce(v_name, case when char_length(v_goal) <= 60 then v_goal else left(regexp_replace(left(v_goal, 59), '\s+\S*$', ''), 59) || '…' end);
$patch$, ''],
		array[v_begins, 'payer_user_id, started_by, name, goal)', 'payer_user_id, started_by, name, goal, name_from)'],
		array[v_begins, 'left(p_started_by, 160), v_name, v_goal', $patch$left(p_started_by, 160), coalesce(v_name, public.qorpera_thread_goal_name(v_goal)), v_goal, case when v_name is null then 'goal' else 'member' end$patch$],
		array[v_changes, $patch$public.qorpera_thread_line(p_change ->> 'name', 'name', 60, false)$patch$, $patch$public.qorpera_thread_line(public.qorpera_thread_plain_name(p_change ->> 'name'), 'name', 60, false)$patch$],
		array[v_changes, 'set name = coalesce(v_name, name), goal = coalesce(v_goal, goal)',
			$patch$set name = coalesce(v_name, case when v_goal is not null and name_from = 'goal' then public.qorpera_thread_goal_name(v_goal) end, name), name_from = case when v_name is not null then 'member' else name_from end, goal = coalesce(v_goal, goal)$patch$],
		array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $patch$'name', p_thread.name, $patch$, $patch$'name', p_thread.name, 'nameFrom', p_thread.name_from, $patch$],
		array['public.qorpera_thread_turn(jsonb)', $patch$'name', v_thread.name, 'goal', v_thread.goal, $patch$, $patch$'name', v_thread.name, 'nameFrom', v_thread.name_from, 'nameWanted', public.qorpera_thread_name_wanted(v_thread, v_round.number), 'goal', v_thread.goal, $patch$]];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if v_i = 1 or v_patches[v_i][1] <> v_patches[v_i - 1][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001572000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i][1] <> v_patches[v_i + 1][1] then execute v_definition; end if;
	end loop;
end $do$;

revoke all on function public.qorpera_thread_goal_name(text), public.qorpera_thread_plain_name(text), public.qorpera_thread_name_refused(public.qorpera_threads, text), public.qorpera_thread_names_itself(jsonb, text), public.qorpera_thread_name_wanted(public.qorpera_threads, integer)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_thread_names_itself(jsonb, text) to service_role;
