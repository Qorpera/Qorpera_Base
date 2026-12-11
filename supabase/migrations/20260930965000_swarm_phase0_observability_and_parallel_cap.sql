set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_get_my_claude_parallel_cap()') is not null then
		raise exception '20260930965000_swarm_phase0_observability_and_parallel_cap is already applied';
	end if;
	if to_regclass('public.qorpera_claude_parallel_runs') is null
		or to_regclass('public.qorpera_claude_member_parallel_caps') is null
		or to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') is null
		or to_regprocedure('public.qorpera_claude_worker_run_cap(uuid)') is null
		or to_regprocedure('public.qorpera_claude_worker_lease_live(public.qorpera_claude_worker_leases)') is null then
		raise exception '20260930965000 requires 20260930837000 and runtime observation migrations first';
	end if;
end $$;

create temp table sp0_before as
select p.oid, (to_jsonb(p) - 'prosrc') as fields
from pg_proc as p
where p.oid in (
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	'public.qorpera_claude_worker_run_cap()'::regprocedure
);

create function pg_temp.sp0_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930965000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.sp0_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[
		$old$'place_phone_call','read_phone_call',$old$,
		$new$'place_phone_call','read_phone_call','more_tools',$new$
	]
);

alter table public.qorpera_claude_parallel_runs
	alter column cap set default 16;

update public.qorpera_claude_parallel_runs
set cap = 16
where only_row and cap < 16;

select pg_temp.sp0_patch(
	'public.qorpera_claude_worker_run_cap()'::regprocedure,
	array[
		$old$coalesce((select runs.cap from public.qorpera_claude_parallel_runs runs where runs.only_row), 1)::integer$old$,
		$new$coalesce((select runs.cap from public.qorpera_claude_parallel_runs runs where runs.only_row), 16)::integer$new$
	]
);

create function public.qorpera_get_my_claude_parallel_cap()
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_user_id uuid := auth.uid();
	v_global integer;
	v_override integer;
	v_active integer;
begin
	if auth.role() is distinct from 'authenticated' or v_user_id is null then
		raise exception 'Authenticated member required' using errcode = '42501';
	end if;
	v_global := public.qorpera_claude_worker_run_cap();
	select member_cap.cap::integer
	into v_override
	from public.qorpera_claude_member_parallel_caps member_cap
	where member_cap.member_user_id = v_user_id;
	select count(*)::integer
	into v_active
	from public.qorpera_claude_worker_leases lease
	where lease.owner_user_id = v_user_id
		and public.qorpera_claude_worker_lease_live(lease);
	return jsonb_build_object(
		'schema', 'qorpera.member-claude-parallel-cap/v1',
		'effectiveCap', coalesce(v_override, v_global),
		'globalDefaultCap', v_global,
		'overrideCap', v_override,
		'activeCount', v_active,
		'minCap', 1,
		'maxCap', 64
	);
end $$;

create function public.qorpera_set_my_claude_parallel_cap(p_cap smallint)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
	v_user_id uuid := auth.uid();
begin
	if auth.role() is distinct from 'authenticated' or v_user_id is null then
		raise exception 'Authenticated member required' using errcode = '42501';
	end if;
	if p_cap is null then
		delete from public.qorpera_claude_member_parallel_caps
		where member_user_id = v_user_id;
	else
		if p_cap not between 1 and 64 then
			raise exception 'Claude parallel cap must be between 1 and 64' using errcode = '22023';
		end if;
		insert into public.qorpera_claude_member_parallel_caps(member_user_id, cap, updated_at)
		values (v_user_id, p_cap, clock_timestamp())
		on conflict (member_user_id) do update
			set cap = excluded.cap,
				updated_at = clock_timestamp();
	end if;
	return public.qorpera_get_my_claude_parallel_cap();
end $$;

revoke all on function public.qorpera_get_my_claude_parallel_cap(),
	public.qorpera_set_my_claude_parallel_cap(smallint)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

grant execute on function public.qorpera_get_my_claude_parallel_cap(),
	public.qorpera_set_my_claude_parallel_cap(smallint)
	to authenticated;

do $$
declare
	v_owner name;
	v_bad text;
begin
	for v_owner in
		select distinct pg_get_userbyid(proowner)
		from pg_proc
		where oid = any(array[
			'public.qorpera_get_my_claude_parallel_cap()'::regprocedure,
			'public.qorpera_set_my_claude_parallel_cap(smallint)'::regprocedure
		])
	loop
		if v_owner in ('anon', 'authenticated', 'service_role', 'qorpera_secret_broker') then
			raise exception '20260930965000 function has an API owner: %', v_owner;
		end if;
		execute format(
			'grant select on public.qorpera_claude_parallel_runs, public.qorpera_claude_worker_leases to %I',
			v_owner
		);
		execute format(
			'grant select, insert, update, delete on public.qorpera_claude_member_parallel_caps to %I',
			v_owner
		);
		execute format(
			'grant execute on function public.qorpera_claude_worker_run_cap(), public.qorpera_claude_worker_lease_live(public.qorpera_claude_worker_leases), public.qorpera_get_my_claude_parallel_cap() to %I',
			v_owner
		);
	end loop;

	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join sp0_before as b on b.oid = p.oid
	where p.pronamespace = 'public'::regnamespace
		and b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930965000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.sp0_patch(regprocedure, text[]);
drop table sp0_before;
