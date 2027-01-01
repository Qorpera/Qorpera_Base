set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_keeps_checkouts(uuid)') is null then
		raise exception '20261001524300 needs 20261001524000'; end if;
end $$;

create function public.qorpera_code_care_thread_homes(p_worker_id uuid, p_attachment_token uuid, p_uids integer[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_here public.qorpera_runtime_workers%rowtype;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Coding machine custody required' using errcode = '42501'; end if;
	if coalesce(cardinality(p_uids), 0) not between 1 and 4096 or array_position(p_uids, null) is not null then
		raise exception 'Between 1 and 4096 homes are asked for' using errcode = '22023'; end if;
	select worker.* into v_here from public.qorpera_coding_sessions as session
	join public.qorpera_runtime_workers as worker on worker.id = session.worker_id
	where session.worker_id = p_worker_id and session.attachment_token = p_attachment_token and session.attached_machine_id is not null;
	if not found then raise exception 'Coding attachment is not current' using errcode = '42501'; end if;
	return jsonb_build_object('schema', 'qorpera.code-care-thread-homes/v1', 'ended', (
		select coalesce(jsonb_agg(home.guest_uid order by home.guest_uid), '[]') from public.qorpera_coding_session_uids as home
		join public.qorpera_threads as thread on thread.worker_id = home.worker_id and thread.state = 'ended'
		join public.qorpera_runtime_workers as worker on worker.id = home.worker_id and worker.state <> 'active'
		where home.environment_id = v_here.environment_id and home.member_user_id = v_here.owner_user_id and home.guest_uid = any (p_uids)
			and not exists (select 1 from public.qorpera_thread_rounds as round where round.thread_id = thread.id and round.ended_at is null)
			and not exists (select 1 from public.qorpera_coding_session_turns as turn where turn.worker_id = worker.id and turn.outcome is null)
			and not public.qorpera_thread_keeps_checkouts(worker.id)));
end $$;
revoke all on function public.qorpera_code_care_thread_homes(uuid, uuid, integer[]) from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_code_care_thread_homes(uuid, uuid, integer[]) to service_role;
