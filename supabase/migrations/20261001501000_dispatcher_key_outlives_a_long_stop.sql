set local lock_timeout = '3s';

alter table public.qorpera_runner_orchestrators add column control_rotated_at timestamptz;

create or replace function public.qorpera_rotate_runner_orchestrator_control(
	p_orchestrator_id uuid,
	p_presented_token_sha256 text,
	p_next_token_sha256 text,
	p_control_token_seconds integer default 604800
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_orchestrator public.qorpera_runner_orchestrators%rowtype;
	v_renewable_until timestamptz;
begin
	if auth.role() is distinct from 'service_role' or p_orchestrator_id is null
		or coalesce(p_presented_token_sha256, '') !~ '^[0-9a-f]{64}$'
		or coalesce(p_next_token_sha256, '') !~ '^[0-9a-f]{64}$'
		or coalesce(p_control_token_seconds, 0) not between 300 and 604800 then
		raise exception 'orchestrator control rotation is invalid' using errcode = '42501';
	end if;
	select orchestrator.* into v_orchestrator
	from public.qorpera_runner_orchestrators as orchestrator
	where orchestrator.id = p_orchestrator_id
	for update;
	-- WHY: A key the dispatcher made itself is renewed for 30 days after it ends, so a stop of a week does not lock
	-- every company out. It does no work until then. An install key ends when it was said to.
	v_renewable_until := v_orchestrator.control_token_expires_at
		+ case when v_orchestrator.control_rotated_at is null then interval '0' else interval '30 days' end;
	if v_orchestrator.id is null or v_orchestrator.status not in ('active', 'draining')
		or v_orchestrator.control_token_sha256 <> p_presented_token_sha256
		or v_renewable_until <= statement_timestamp() then
		raise exception 'orchestrator control rotation is unavailable' using errcode = '42501';
	end if;
	-- WHY: A replay renews a key the dispatcher made itself, else one that lost the answer and then stood still for a
	-- week is told it has a new key while its calls are refused. An install key cannot renew itself.
	if p_next_token_sha256 <> p_presented_token_sha256 or v_orchestrator.control_rotated_at is not null then
		update public.qorpera_runner_orchestrators
		set control_token_sha256 = p_next_token_sha256,
			control_token_expires_at = statement_timestamp() + make_interval(secs => p_control_token_seconds),
			control_rotated_at = statement_timestamp(),
			last_heartbeat_at = statement_timestamp()
		where id = v_orchestrator.id
		returning * into v_orchestrator;
	end if;
	return jsonb_build_object(
		'orchestrator_id', v_orchestrator.id,
		'status', v_orchestrator.status,
		'control_token_expires_at', v_orchestrator.control_token_expires_at
	);
end
$$;

revoke all on function public.qorpera_rotate_runner_orchestrator_control(uuid, text, text, integer)
	from public, anon, authenticated;

do $$
declare
	v_function constant regprocedure :=
		'public.qorpera_register_runner_orchestrator(uuid,text,text,text,integer)'::regprocedure;
	v_source text := pg_get_functiondef(v_function);
	v_old constant text := 'control_token_expires_at = excluded.control_token_expires_at,';
begin
	if length(v_source) - length(replace(v_source, v_old, '')) <> length(v_old) then
		raise exception 'Expected one key ending in qorpera_register_runner_orchestrator';
	end if;
	execute replace(v_source, v_old, v_old || '
		control_rotated_at = null,');
end $$;
