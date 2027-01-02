do $$
begin
	if to_regprocedure('public.qorpera_thread_shut(public.qorpera_threads)') is null then
		raise exception '20261001557000 stands on 20261001549600' using errcode = '55000'; end if;
end $$;

create function public.qorpera_thread_word_of(p_thread public.qorpera_threads, p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when p_thread.state = 'back' or p_thread.state <> 'ended' and public.qorpera_thread_open_question(p_thread.id) is not null
		then jsonb_build_object('you', p_thread.payer_user_id is not distinct from p_user_id, 'name', p_thread.started_by) end
$$;
comment on function public.qorpera_thread_word_of(public.qorpera_threads, uuid) is
	'20261001557000: whose word a thread waits for, when it has asked something or given its goal back: only the one whose plan pays for it can give that. needsYou counts other things too, so nobody can tell from it.';

do $do$
declare
	v_before constant text := $p$'changedAt', public.qorpera_thread_time(p_thread.changed_at)$p$;
	v_definition constant text := pg_get_functiondef('public.qorpera_thread_summary(public.qorpera_threads,uuid)'::regprocedure);
begin
	if (char_length(v_definition) - char_length(replace(v_definition, v_before, ''))) / char_length(v_before) <> 1 then
		raise exception '20261001557000 does not know qorpera_thread_summary any more'; end if;
	execute replace(v_definition, v_before, $p$'wordOf', public.qorpera_thread_word_of(p_thread, p_user_id), $p$ || v_before);
end $do$;

revoke all on function public.qorpera_thread_word_of(public.qorpera_threads, uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
