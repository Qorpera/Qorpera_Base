set local lock_timeout = '3s';

create or replace function public.qorpera_folder_read_actor(p_environment_id uuid, p_actor jsonb)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_kind text := p_actor ->> 'kind'; v_profile uuid;
begin
	-- WHY: runtime activation guards check position('20260930001000' in prosrc) for the deletion guard.
	if v_kind in ('platform', 'member') then
		if exists (select 1 from public.qorpera_company_files f
			join public.qorpera_company_deletions d on d.profile_id = f.profile_id
			where f.environment_id = p_environment_id and f.core = 'folder-v2') then
			raise exception 'Company is being deleted' using errcode = '55000';
		end if;
		if v_kind = 'platform' and p_actor - array['kind'] = '{}'::jsonb then return null; end if;
		if v_kind = 'member' and p_actor - array['kind','userId'] = '{}'::jsonb
			and coalesce(p_actor ->> 'userId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
			return p_actor;
		end if;
	end if;
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id and core = 'folder-v2';
	if v_kind = 'view' then
		if v_profile is null then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
		return public.qorpera_folder_view_resolve(p_environment_id, v_profile, p_actor) - 'lockTargets' - 'attribution';
	end if;
	if v_kind is distinct from 'run' or p_actor - array['kind','runId','jobId','runnerId','assignmentId'] <> '{}'::jsonb
		or coalesce(p_actor ->> 'runId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'jobId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'runnerId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'assignmentId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
		raise exception 'Folder actor is invalid' using errcode = '22023';
	end if;
	if v_profile is null then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
	if public.qorpera_company_execution_paused(v_profile) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	return public.qorpera_folder_run_resolve(p_environment_id, v_profile, p_actor) - 'lockTargets' - 'attribution';
end $$;
