-- WHY: a session left the Sessions list for good once its work was approved or thrown away. A session now stays
-- until a member removes it, so the read has to tell a removed session from one that only has nothing open.
set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_get_surface_workspace(uuid)') is null
		or to_regprocedure('public.qorpera_surface_session_json(public.qorpera_surface_sessions)') is null
		or to_regprocedure('public.qorpera_discard_surface_session(uuid)') is null
		or to_regprocedure('public.qorpera_assert_surface_member(uuid,boolean)') is null then
		raise exception '20260930955000 requires the surface session migrations first';
	end if;
	if to_regprocedure('public.qorpera_remove_surface_session(uuid)') is not null then
		raise exception '20260930955000_surface_sessions_stay is already applied';
	end if;
end $$;

alter table public.qorpera_surface_sessions add column removed_at timestamptz;

-- WHY: until now a thrown-away session was gone from every list. Those stay gone; approved ones come back.
update public.qorpera_surface_sessions
set removed_at = coalesce(closed_at, updated_at)
where state = 'discarded';

create function public.qorpera_surface_session_returns()
returns trigger language plpgsql set search_path = '' as $$
begin
	new.removed_at := null;
	return new;
end $$;
revoke all on function public.qorpera_surface_session_returns()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create trigger qorpera_surface_sessions_return
	before update of state on public.qorpera_surface_sessions
	for each row
	when (old.removed_at is not null and new.state not in ('completed', 'discarded'))
	execute function public.qorpera_surface_session_returns();

create function public.qorpera_remove_surface_session(p_session_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
begin
	select * into v_session from public.qorpera_surface_sessions where id = p_session_id;
	if v_session.id is null or v_session.is_internal then
		raise exception 'Surface session not found' using errcode = 'P0002';
	end if;
	perform public.qorpera_assert_surface_member(v_session.profile_id, true);
	if v_session.state not in ('completed', 'discarded') then
		perform public.qorpera_discard_surface_session(p_session_id);
	end if;
	update public.qorpera_surface_sessions
	set removed_at = coalesce(removed_at, clock_timestamp())
	where id = p_session_id and state in ('completed', 'discarded')
	returning * into v_session;
	if not found then
		raise exception 'Surface session is still working' using errcode = '55000';
	end if;
	return public.qorpera_surface_session_json(v_session);
end $$;
revoke all on function public.qorpera_remove_surface_session(uuid) from public, anon;
grant execute on function public.qorpera_remove_surface_session(uuid) to authenticated;

create function pg_temp.sss_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930955000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.sss_patch('public.qorpera_surface_session_json(public.qorpera_surface_sessions)'::regprocedure, array[
$old$		'closedAt', p_session.closed_at$old$,
$new$		'closedAt', p_session.closed_at,
		'removedAt', p_session.removed_at$new$
]);

-- WHY: a removed session that landed work stays in the read (Undo and the publish list look its changes up there),
-- after the ones still listed, so it never takes a listed session's place.
select pg_temp.sss_patch('public.qorpera_get_surface_workspace(uuid)'::regprocedure, array[
$old$	select coalesce(jsonb_agg(public.qorpera_surface_session_json(s) order by s.closed_at desc nulls last), '[]'::jsonb)
	into v_history_sessions$old$,
$new$	select coalesce(
		jsonb_agg(
			public.qorpera_surface_session_json(s) order by (s.removed_at is not null), s.closed_at desc nulls last
		),
		'[]'::jsonb
	)
	into v_history_sessions$new$,
$old$		where s.surface_id = p_surface_id and not s.is_internal and s.state in ('completed', 'discarded')
		order by s.closed_at desc nulls last
		limit 30$old$,
$new$		where s.surface_id = p_surface_id and not s.is_internal and s.state in ('completed', 'discarded')
			and (s.removed_at is null or s.state = 'completed')
		order by (s.removed_at is not null), s.closed_at desc nulls last
		limit 60$new$
]);

comment on column public.qorpera_surface_sessions.removed_at is
	'20260930955000: when a member removed the session from the Sessions list; null while it is listed.';
