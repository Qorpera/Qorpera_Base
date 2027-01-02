set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_coding_storage_settled(text,text,text,jsonb)') is not null then
		raise exception '20261001575000_coding_storage_is_cleared is already applied' using errcode = '55000'; end if;
end $$;

create table public.qorpera_coding_storage_marks (
	id uuid primary key default gen_random_uuid(),
	machine_id_sha256 text not null check (machine_id_sha256 ~ '^[0-9a-f]{64}$'),
	root_path text not null check (root_path ~ '^/' and octet_length(root_path) <= 1024),
	mark uuid not null unique,
	previous uuid,
	marked_at timestamptz not null default clock_timestamp()
);
comment on table public.qorpera_coding_storage_marks is
	'The mark a coding storage carries and this database knows. It changes on both with every pass that removes.';
alter table public.qorpera_coding_storage_marks enable row level security;
revoke all on public.qorpera_coding_storage_marks from public, anon, authenticated, service_role;

create function public.qorpera_coding_storage_mark(p_owner text, p_machine_id_sha256 text, p_root_path text, p_current uuid, p_next uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_mark public.qorpera_coding_storage_marks%rowtype;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Coding executor authority required' using errcode = '42501'; end if;
	if not exists (select 1 from public.qorpera_coding_executors as executor where executor.owner = p_owner
		and executor.nas_machine_id_sha256 = p_machine_id_sha256 and executor.nas_policy ->> 'rootPath' = p_root_path) then
		raise exception 'This coding storage is not an executor''s of this database' using errcode = '42501'; end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera_coding_storage_mark', 0));
	-- WHY: a copy of this database has the mark too, as it stood when the copy was made. It is told apart only because the
	-- mark goes on with every removing pass: what the storage carries then is none the copy knows.
	select * into v_mark from public.qorpera_coding_storage_marks as known
	where case when p_current is null then known.machine_id_sha256 = p_machine_id_sha256 and known.root_path = p_root_path
		else p_current in (known.mark, known.previous) end
	order by known.marked_at desc limit 1;
	if v_mark.id is null then
		if p_current is not null then return 'different'; end if;
		if p_next is null then return 'none'; end if;
		insert into public.qorpera_coding_storage_marks(machine_id_sha256, root_path, mark) values (p_machine_id_sha256, p_root_path, p_next);
		return 'first';
	end if;
	if p_current is null and v_mark.previous is not null then return 'different'; end if;
	if v_mark.mark is distinct from p_current and v_mark.marked_at > clock_timestamp() - interval '15 minutes' then return 'busy'; end if;
	if p_next is not null then
		update public.qorpera_coding_storage_marks set mark = p_next, previous = p_current, marked_at = clock_timestamp() where id = v_mark.id;
	end if;
	return case when p_current is null then case when p_next is null then 'none' else 'first' end
		when v_mark.mark = p_current then 'same' else 'behind' end;
end $$;
comment on function public.qorpera_coding_storage_mark(text, text, text, uuid, uuid) is
	'Whether the mark on a coding storage is the one this database knows, and the next one in its place. Only same allows a pass to remove. first: neither had one. behind: a pass ended after it was changed here and before it was there. busy: that was less than 15 minutes ago. different: another database''s, or this one was put back. none: no mark yet. Without a next one it changes nothing.';
revoke all on function public.qorpera_coding_storage_mark(text, text, text, uuid, uuid) from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_coding_storage_mark(text, text, text, uuid, uuid) to service_role;

create function public.qorpera_coding_storage_settled(p_owner text, p_machine_id_sha256 text, p_root_path text, p_sessions jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_settled jsonb;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Coding executor authority required' using errcode = '42501'; end if;
	if jsonb_typeof(p_sessions) is distinct from 'array' or jsonb_array_length(p_sessions) not between 1 and 200
		or exists (select 1 from jsonb_array_elements(p_sessions) as item(value) where jsonb_typeof(item.value) is distinct from 'object'
			or exists (select 1 from unnest(array['companyId', 'environmentId', 'workerId']) as field(name)
				where coalesce(item.value ->> field.name, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) then
		raise exception 'Coding storage sessions are invalid' using errcode = '22023'; end if;
	-- WHY: a database that does not know this storage knows none of its companies either, and would call every one of them
	-- deleted. Only the one whose executor works on exactly this storage may say that a company is gone.
	if not exists (select 1 from public.qorpera_coding_executors as executor where executor.owner = p_owner
		and executor.nas_machine_id_sha256 = p_machine_id_sha256 and executor.nas_policy ->> 'rootPath' = p_root_path) then
		raise exception 'This coding storage is not an executor''s of this database' using errcode = '42501'; end if;
	select coalesce(jsonb_agg(jsonb_build_object('workerId', asked.worker_id, 'settled', asked.settled) order by asked.place), '[]') into v_settled from (
		select item.place, (item.value ->> 'workerId')::uuid as worker_id, case
			when not exists (select 1 from public.qorpera_profiles as profile where profile.id = (item.value ->> 'companyId')::uuid)
				and not exists (select 1 from public.qorpera_company_environments as environment where environment.id = (item.value ->> 'environmentId')::uuid)
				and not exists (select 1 from public.qorpera_runtime_workers as worker where worker.id = (item.value ->> 'workerId')::uuid)
				then 'company'
			when exists (select 1 from public.qorpera_coding_sessions as session where session.worker_id = (item.value ->> 'workerId')::uuid
				and session.profile_id = (item.value ->> 'companyId')::uuid and session.environment_id = (item.value ->> 'environmentId')::uuid
				and session.archived_at < clock_timestamp() - interval '30 days' and session.phase not in ('preparing', 'running', 'publishing')
				and session.attached_machine_id is null and coalesce(session.lease_until, '-infinity') < clock_timestamp())
				then 'session' end as settled
		from jsonb_array_elements(p_sessions) with ordinality as item(value, place)) as asked
	where asked.settled is not null;
	return v_settled;
end $$;
comment on function public.qorpera_coding_storage_settled(text, text, text, jsonb) is
	'Which of these sessions'' folders on the coding storage may go: company, when nothing of its company is left; session, when it was archived 30 days ago and nothing of it runs. Every other is left out and stays.';
revoke all on function public.qorpera_coding_storage_settled(text, text, text, jsonb) from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_coding_storage_settled(text, text, text, jsonb) to service_role;
