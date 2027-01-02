set local lock_timeout = '3s';

create function public.qorpera_stranger_shut_out(p_stranger public.qorpera_surface_sessions)
returns text language sql stable security definer set search_path = '' as $$
	select live.value ->> 'address' from jsonb_array_elements(public.qorpera_live_addresses(p_stranger.profile_id)) with ordinality as live(value, place)
	where p_stranger.state in ('ready', 'completed') and p_stranger.checks_summary ->> 'status' = 'skipped' and not p_stranger.origin_ref ? 'looksAt'
		and lower(p_stranger.checks_summary ->> 'summary') ~ ('(^|[^a-z0-9.-])' || replace(split_part(live.value ->> 'address', '/', 3), '.', '\.') || '($|[^a-z0-9.-]|\.($|[^a-z0-9-]))')
		-- WHY: a hand-in of an agent thread has an "untried" of its own, and without it the card would say that a stranger saw it work.
		and not exists (select 1 from public.qorpera_surface_sessions as session where session.id = p_stranger.tries_session_id and session.origin_kind = 'thread')
	order by live.place limit 1
$$;
comment on function public.qorpera_stranger_shut_out(public.qorpera_surface_sessions) is
	'20261001560000: the live address of the company that kept a stranger from seeing the sentence come true. Only the answer skipped with such an address named whole in it counts, so nothing else excuses a part nobody tried.';

create function public.qorpera_to_prove_shut_out(p_session public.qorpera_surface_sessions, p_stranger public.qorpera_surface_sessions, p_saw text)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_address constant text := public.qorpera_stranger_shut_out(p_stranger);
	v_says constant text := left('A stranger could not try what is behind ' || v_address || ', because machines of agents cannot open it. Nobody has tried that part. What they saw: ' || p_saw, 1000);
begin
	if p_stranger.origin_ref -> 'triesWork' <> public.qorpera_to_prove_work(p_session.id) then
		perform public.qorpera_to_prove_stop(p_session, 'The work changed while a stranger tried it, so nobody has tried what is there now. Retry the turn before shipping.');
		return;
	end if;
	insert into public.qorpera_to_prove_hand_ins(session_id, untried) values (p_session.id, true)
	on conflict (session_id) do update set shown_entry_id = null, untried = true, said_at = clock_timestamp();
	-- WHY: it stays unproven and leaves the list, where somebody else would take it up again while this waits for a yes.
	update public.qorpera_to_prove set place = 'drawer', last_seen = left('Nobody could try what is behind ' || v_address || '. ' || p_saw, 500), updated_at = clock_timestamp()
	where id = p_stranger.to_prove_id and place = 'list';
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (p_session.profile_id, p_session.id, 'system', v_says);
	update public.qorpera_surface_sessions set state = 'ready', updated_at = clock_timestamp() where id = p_session.id returning * into v_session;
	perform public.qorpera_to_prove_ends(v_session, v_says);
end $$;
comment on function public.qorpera_to_prove_shut_out(public.qorpera_surface_sessions, public.qorpera_surface_sessions, text) is
	'20261001560000: work whose sentence lies behind a live address goes to a person as untried: neither passed nor sent back, never live without a yes, with what was seen and what could not be opened.';
revoke all on function public.qorpera_stranger_shut_out(public.qorpera_surface_sessions), public.qorpera_to_prove_shut_out(public.qorpera_surface_sessions, public.qorpera_surface_sessions, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

do $$
declare v_patch record; v_text text;
begin
	for v_patch in select * from (values
		('public.qorpera_stranger_ended()'::regprocedure, E'\telsif v_answer = ''failed'' and v_tries < 2 then\n',
			E'\telsif public.qorpera_stranger_shut_out(new) is not null then\n\t\tperform public.qorpera_to_prove_shut_out(v_session, new, v_saw);\n\telsif v_answer = ''failed'' and v_tries < 2 then\n'),
		('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure, '(''liveAddresses'', public.qorpera_live_addresses(v_session.profile_id))',
			'(''liveAddresses'', public.qorpera_live_addresses(v_session.profile_id), ''liveMayStayUntried'', '
				|| 'not exists (select 1 from public.qorpera_surface_sessions as tried where tried.id = v_session.tries_session_id and tried.origin_kind = ''thread''))')
	) as known(func, old, new) loop
		v_text := pg_catalog.pg_get_functiondef(v_patch.func);
		if (char_length(v_text) - char_length(replace(v_text, v_patch.old, ''))) / char_length(v_patch.old) <> 1 then
			raise exception '20261001560000 does not know % any more', v_patch.func; end if;
		execute replace(v_text, v_patch.old, v_patch.new);
	end loop;
end $$;
