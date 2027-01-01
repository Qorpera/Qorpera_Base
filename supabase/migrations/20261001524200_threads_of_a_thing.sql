set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_thread_hand_ins') is null then
		raise exception '20261001524200 needs 20261001524000'; end if;
end $$;

create function public.qorpera_read_thing_threads(p_surface_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_profile uuid;
begin
	select surface.profile_id into v_profile from public.qorpera_surfaces as surface where surface.id = p_surface_id;
	if not found then raise exception 'There is no such thing' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_profile, false);
	return jsonb_build_object('schema', 'qorpera.thing-threads/v1', 'threads', coalesce((select jsonb_agg(jsonb_build_object('threadId', made.thread_id, 'sessionIds', made.sessions)
			order by made.last_at desc, made.thread_id)
		from (select hand_in.thread_id, max(hand_in.changed_at) as last_at, coalesce(jsonb_agg(hand_in.session_id order by hand_in.asked_at, hand_in.id) filter (where hand_in.session_id is not null), '[]') as sessions
			from public.qorpera_thread_hand_ins as hand_in where hand_in.surface_id = p_surface_id group by hand_in.thread_id) as made), '[]'));
end $$;

create function public.qorpera_thread_holds(p_hand_in public.qorpera_thread_hand_ins)
returns jsonb language sql stable security definer set search_path = '' as $$
	with word as materialized (
		select entry.seq, entry.at, entry.kind, entry.says, entry.about, lead(entry.kind) over (order by entry.seq) as next_kind, lead(entry.says) over (order by entry.seq) as next_says
		from public.qorpera_thread_entries as entry where entry.hand_in_id = p_hand_in.id and entry.kind in ('handed_in', 'passed', 'sent_back', 'refused', 'unchanged')
	), tried as (
		select part.value ->> 'headSha' as head_sha, part.value ->> 'title' as title, (part.value ->> 'at')::timestamptz as at, coalesce((select word.about ->> 'saw' from word
			where word.kind = 'passed' and word.at >= (part.value ->> 'at')::timestamptz order by word.seq limit 1), '') as saw
		from jsonb_array_elements(p_hand_in.held) as part(value)
	), piece as (
		select tried.head_sha, tried.title, tried.at, tried.saw from tried
		union all select distinct on (word.says) null, word.says, word.at, null from word
		where word.kind = 'handed_in' and word.next_kind = 'handed_in' and word.next_says <> word.says and word.says <> p_hand_in.title and not exists (select 1 from tried where tried.title = word.says)
	)
	select coalesce(jsonb_agg(jsonb_build_object('headSha', piece.head_sha, 'title', piece.title, 'saw', piece.saw, 'at', public.qorpera_thread_time(piece.at)) order by piece.at, piece.title), '[]') from piece
$$;

create function public.qorpera_thread_waits(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('handInId', piece.id, 'title', piece.title, 'before', greatest(jsonb_array_length(piece.holds) - 1, 0), 'since', public.qorpera_thread_time(piece.since))
		order by piece.since, piece.id), '[]')
	from (select hand_in.id, hand_in.title, holds.told as holds, coalesce((holds.told -> 0 ->> 'at')::timestamptz, hand_in.told_at) as since
		from public.qorpera_thread_hand_ins as hand_in cross join lateral (select public.qorpera_thread_holds(hand_in) as told offset 0) as holds
		where hand_in.thread_id = p_thread.id and hand_in.state = 'waiting') as piece
$$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_read_thread(uuid,bigint,integer)', $patch$'holds', (select coalesce(jsonb_agg(jsonb_build_object('headSha', part.value ->> 'headSha', 'title', part.value ->> 'title') order by part.place), '[]') from jsonb_array_elements(hand_in.held) with ordinality as part(value, place)),$patch$,
		$patch$'holds', public.qorpera_thread_holds(hand_in),$patch$],
	array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $patch$'now', standing.now, 'nowWhy', standing.why,$patch$,
		$patch$'now', standing.now, 'nowWhy', standing.why, 'waits', public.qorpera_thread_waits(p_thread),$patch$],
	array['public.qorpera_company_made(uuid,timestamptz)', $patch$'sessionId', surface.last_session_id,$patch$,
		$patch$'sessionId', surface.last_session_id, 'threadId', (select session.thread_id from public.qorpera_surface_sessions as session where session.id = surface.last_session_id),$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001524200: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_read_thing_threads(uuid), public.qorpera_thread_holds(public.qorpera_thread_hand_ins), public.qorpera_thread_waits(public.qorpera_threads) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_thing_threads(uuid) to authenticated;
comment on function public.qorpera_read_thing_threads(uuid) is
	'20261001524200: which agent threads have handed something in for one thing, the latest first, with the sessions of what they handed in.';
