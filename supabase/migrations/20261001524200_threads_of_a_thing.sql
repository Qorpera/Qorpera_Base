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

revoke all on function public.qorpera_read_thing_threads(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_read_thing_threads(uuid) to authenticated;
comment on function public.qorpera_read_thing_threads(uuid) is
	'20261001524200: which agent threads have handed something in for one thing, the latest first, with the sessions of what they handed in.';
