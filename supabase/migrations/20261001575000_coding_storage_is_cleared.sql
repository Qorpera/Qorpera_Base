set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_coding_storage_settled(text,text,text,jsonb)') is not null then
		raise exception '20261001575000_coding_storage_is_cleared is already applied' using errcode = '55000'; end if;
end $$;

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
