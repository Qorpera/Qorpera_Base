set local lock_timeout = '3s';

alter table public.qorpera_runner_orchestrators
	add column control_rotated_at timestamptz,
	add column control_revived_at timestamptz;

create table public.qorpera_runner_orchestrator_keys (
	orchestrator_id uuid not null references public.qorpera_runner_orchestrators(id) on delete cascade,
	token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
	first_held_at timestamptz not null default statement_timestamp(),
	primary key (orchestrator_id, token_sha256)
);
alter table public.qorpera_runner_orchestrator_keys enable row level security;
revoke all on public.qorpera_runner_orchestrator_keys from public, anon, authenticated, service_role, qorpera_secret_broker;
comment on table public.qorpera_runner_orchestrator_keys is
	'20261001501000: the hash of every control key an orchestrator has held, so that a spent key is refused. '
	'A renewal adds one row, about two a week for each orchestrator, so nothing prunes it.';

create function public.qorpera_keep_runner_orchestrator_key()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	insert into public.qorpera_runner_orchestrator_keys(orchestrator_id, token_sha256)
	values (new.id, new.control_token_sha256) on conflict do nothing;
	return null;
end $$;
revoke all on function public.qorpera_keep_runner_orchestrator_key()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
create trigger qorpera_runner_orchestrators_keep_key
	after insert or update of control_token_sha256 on public.qorpera_runner_orchestrators
	for each row execute function public.qorpera_keep_runner_orchestrator_key();
insert into public.qorpera_runner_orchestrator_keys(orchestrator_id, token_sha256)
select id, control_token_sha256 from public.qorpera_runner_orchestrators;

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
		or v_renewable_until <= statement_timestamp()
		or (p_next_token_sha256 <> p_presented_token_sha256 and exists (
			select 1 from public.qorpera_runner_orchestrator_keys as held
			where held.orchestrator_id = v_orchestrator.id and held.token_sha256 = p_next_token_sha256)) then
		raise exception 'orchestrator control rotation is unavailable' using errcode = '42501';
	end if;
	-- WHY: A replay is answered but prolongs nothing. A dispatcher that lost an answer swaps the key in its next pass.
	if p_next_token_sha256 <> p_presented_token_sha256 then
		update public.qorpera_runner_orchestrators as orchestrator
		set control_token_sha256 = p_next_token_sha256,
			control_token_expires_at = statement_timestamp() + make_interval(secs => p_control_token_seconds),
			control_rotated_at = statement_timestamp(),
			control_revived_at = case when orchestrator.control_token_expires_at <= statement_timestamp()
				then statement_timestamp() else orchestrator.control_revived_at end,
			last_heartbeat_at = statement_timestamp()
		where orchestrator.id = v_orchestrator.id
		returning orchestrator.* into v_orchestrator;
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
		control_rotated_at = null,
		control_revived_at = null,');
end $$;

do $$
declare
	v_function constant regprocedure := 'public.qorpera_runtime_bundle_roll_status()'::regprocedure;
	v_source text := pg_get_functiondef(v_function);
	v_old constant text := E'\t\t''undeclared'', (select';
begin
	if length(v_source) - length(replace(v_source, v_old, '')) <> length(v_old) then
		raise exception 'Expected one list of undeclared orchestrators in qorpera_runtime_bundle_roll_status';
	end if;
	execute replace(v_source, v_old, E'\t\t''revived'', (select coalesce(jsonb_agg(jsonb_build_object(\n'
		|| E'\t\t\t''orchestratorId'', orchestrator.id, ''providerAdapter'', orchestrator.provider_adapter,\n'
		|| E'\t\t\t''revivedAt'', orchestrator.control_revived_at, ''lastHeartbeatAt'', orchestrator.last_heartbeat_at)\n'
		|| E'\t\t\torder by orchestrator.control_revived_at desc, orchestrator.id), ''[]''::jsonb)\n'
		|| E'\t\t\tfrom public.qorpera_runner_orchestrators orchestrator\n'
		|| E'\t\t\twhere orchestrator.status <> ''revoked'' and orchestrator.control_revived_at > clock_timestamp() - interval ''30 days''),\n' || v_old);
end $$;
