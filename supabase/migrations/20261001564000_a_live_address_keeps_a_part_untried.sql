set local lock_timeout = '3s';

create function public.qorpera_stranger_shut(p_stranger public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when jsonb_array_length(live.addresses) = 0 then '{}' else jsonb_build_object('shut', live.addresses) end
	from (select coalesce(jsonb_agg(one.value -> 'address' order by one.place), '[]') as addresses from jsonb_array_elements(public.qorpera_live_addresses_for(p_stranger.profile_id, p_stranger.surface_id)) with ordinality as one(value, place)
		where not one.value ? 'own' and not p_stranger.origin_ref ? 'looksAt' and exists (select 1 from public.qorpera_thread_hand_ins as hand_in where hand_in.session_id = p_stranger.tries_session_id)) as live
$$;
comment on function public.qorpera_stranger_shut(public.qorpera_surface_sessions) is
	'20261001564000: the live addresses of the company but that of the thing itself, for the stranger of a thread''s hand-in alone. Machines of agents cannot open them, so each excuses a part behind it that nobody tried, as the name of a missing key does, and nothing else does.';
revoke all on function public.qorpera_stranger_shut(public.qorpera_surface_sessions) from public, anon, authenticated, service_role, qorpera_secret_broker;

create or replace function public.qorpera_untried_parts(p_parts jsonb)
returns text language sql immutable set search_path = '' as $$
	select string_agg((untried.value ->> 'part') || case when untried.value ->> 'needs' like 'https://%' then ' (behind ' else ' (needs ' end || (untried.value ->> 'needs') || ')', ', ' order by untried.place)
	from jsonb_array_elements(p_parts) with ordinality as untried(value, place)
$$;

do $$
declare v_patch record; v_text text;
begin
	for v_patch in select * from (values
		('public.qorpera_stranger_could_not_try(public.qorpera_surface_sessions,jsonb)'::regprocedure, 'public.qorpera_stranger_keys(p_stranger) -> ''keys'';',
			'nullif(coalesce(public.qorpera_stranger_keys(p_stranger) -> ''keys'', ''[]'') || coalesce(public.qorpera_stranger_shut(p_stranger) -> ''shut'', ''[]''), ''[]'');'),
		('public.qorpera_to_prove_turn(public.qorpera_surface_sessions)'::regprocedure, ' || public.qorpera_stranger_keys(p_session)',
			' || public.qorpera_stranger_keys(p_session) || public.qorpera_stranger_shut(p_session)'),
		('public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)'::regprocedure, '% is no secret of this app, so its absence hides nothing.',
			'% is no secret of this app and no other address the company has live, so it hides nothing.'),
		('public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)'::regprocedure, 'each with the key it needs, and', 'each with the key it needs or the other live address it is behind, and')
	) as known(func, old, new) loop
		v_text := pg_catalog.pg_get_functiondef(v_patch.func);
		if (char_length(v_text) - char_length(replace(v_text, v_patch.old, ''))) / char_length(v_patch.old) <> 1 then
			raise exception '20261001564000 does not know % any more', v_patch.func; end if;
		execute replace(v_text, v_patch.old, v_patch.new);
	end loop;
end $$;
