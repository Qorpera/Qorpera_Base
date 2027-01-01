set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text)') is not null then
		raise exception '20261001526000 is already applied'; end if;
	if to_regprocedure('public.qorpera_thread_surfaces(public.qorpera_threads)') is null then
		raise exception '20261001526000 needs 20261001524000'; end if;
end $$;

-- WHY: a round checks out eight things at most, and which eight can change while it runs: a yes to one of them may put
-- another in its place. What a thread may reach does not change with that, or every command of the round would fail.
do $$
declare v_definition text := pg_get_functiondef('public.qorpera_thread_surfaces(public.qorpera_threads)'::regprocedure); v_anchor text;
begin
	foreach v_anchor in array array['FUNCTION public.qorpera_thread_surfaces(', ' limit 8'] loop
		if length(v_definition) - length(replace(v_definition, v_anchor, '')) <> length(v_anchor) then
			raise exception '20261001526000 anchor is not found once: %', v_anchor; end if;
	end loop;
	execute replace(replace(v_definition, 'FUNCTION public.qorpera_thread_surfaces(', 'FUNCTION public.qorpera_thread_reaches('), ' limit 8', '');
end $$;

create function public.qorpera_coding_repository_served(p_session public.qorpera_coding_sessions, p_repository text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select served.repository from (
		select p_session.repository as repository where p_session.workspace_kind = 'git_repo'
		union all
		select public.qorpera_thread_repository(surface) from public.qorpera_threads as thread
		cross join lateral public.qorpera_thread_reaches(thread) as surface
		where thread.worker_id = p_session.worker_id and thread.profile_id = p_session.profile_id
	) as served
	where lower((served.repository ->> 'owner') || '/' || (served.repository ->> 'name')) = p_repository limit 1
$$;

create function public.qorpera_coding_secrets_of(p_session public.qorpera_coding_sessions, p_owner_user_id uuid, p_repository text)
returns table(name text, secret_id uuid) language sql stable security definer set search_path = '' as $$
	select distinct on (upper(secret.secret_name)) upper(secret.secret_name), secret.id
	from public.qorpera_cloud_secrets as secret
	join public.qorpera_cloud_secret_broker_authorities as authority on authority.id = secret.broker_authority_id and authority.status = 'active'
	where secret.profile_id = p_session.profile_id and secret.environment_id = p_session.environment_id
		and secret.connector_id = 'environment' and secret.status = 'active'
		and public.qorpera_coding_environment_name_allowed(secret.secret_name)
		and not public.qorpera_coding_stranger(p_session.surface_session_id)
		and (secret.owner_kind = 'member' and secret.owner_user_id = p_owner_user_id
			or secret.owner_kind = 'company' and exists (select 1 from public.qorpera_coding_environment_grants as environment_grant
				join public.qorpera_profile_members as issuer on issuer.profile_id = environment_grant.profile_id
					and issuer.user_id = environment_grant.issued_by_user_id and issuer.role in ('owner', 'admin')
				where environment_grant.secret_id = secret.id and environment_grant.profile_id = p_session.profile_id
					and environment_grant.environment_id = p_session.environment_id and environment_grant.repository = p_repository
					and environment_grant.status = 'active' and environment_grant.scope in ('all', 'build', 'test')
					and environment_grant.target_env in ('all', 'dev', 'test')))
	order by upper(secret.secret_name), secret.owner_kind = 'company' desc, secret.id
$$;

-- WHY: the executor sets these names by the same rule. The things decide, a name that is two secrets is left out, and
-- the home only adds what no thing has: a member's own secret would otherwise stand against every thing's.
create function public.qorpera_thread_secret_names(p_session public.qorpera_coding_sessions, p_owner_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	with thread as (select * from public.qorpera_threads where worker_id = p_session.worker_id and profile_id = p_session.profile_id),
	things as (
		select surface.id, surface.sort_order, surface.created_at, public.qorpera_thread_repository_name(surface) as repository,
			exists (select 1 from public.qorpera_runtime_workers as worker join public.qorpera_coding_repository_grants as repository_grant
				on repository_grant.environment_id = p_session.environment_id and repository_grant.staff_agent_id = worker.staff_agent_id
				and repository_grant.repository = public.qorpera_thread_repository(surface) and repository_grant.enabled
				where worker.id = p_session.worker_id) as granted
		from thread cross join lateral public.qorpera_thread_surfaces((select one from public.qorpera_threads as one where one.id = thread.id)) as surface
	),
	held as (
		select named.repository, secret.name, secret.secret_id from (select distinct repository from things where granted) as named
		cross join lateral public.qorpera_coding_secrets_of(p_session, p_owner_user_id, named.repository) as secret
	),
	names as (select name, count(distinct secret_id) > 1 as differs from held group by name),
	given as (
		select name from names where not differs
		union
		select secret.name from public.qorpera_coding_secrets_of(p_session, p_owner_user_id,
			lower((p_session.repository ->> 'owner') || '/' || (p_session.repository ->> 'name'))) as secret
		where secret.name not in (select name from names)
	)
	select case when exists (select 1 from thread) then jsonb_build_object(
		'secretNames', (select coalesce(jsonb_agg(name order by name), '[]') from given),
		'threadSecrets', jsonb_build_object(
			'things', (select coalesce(jsonb_agg(jsonb_build_object('surfaceId', things.id, 'names',
					(select coalesce(jsonb_agg(held.name order by held.name), '[]') from held where held.repository = things.repository))
				order by things.sort_order, things.created_at, things.id), '[]') from things),
			'leftOut', (select coalesce(jsonb_agg(name order by name), '[]') from names where differs)))
		else '{}' end
$$;

do $$
declare
	v_old constant regprocedure := 'public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text)'::regprocedure;
	v_context constant regprocedure := 'public.qorpera_read_coding_turn_context(jsonb)'::regprocedure;
	v_environment constant text[] := array[
		'p_executor_owner text)', 'p_executor_owner text, p_repository text default null)',
		E'	v_mask_secrets jsonb; -- 20260930514000 (5j-4)\n', E'	v_mask_secrets jsonb; -- 20260930514000 (5j-4)\n	v_asked jsonb; -- 20261001526000\n',
		E'	if not exists (\n		select 1 from public.qorpera_profile_staff as staff',
		E'	v_asked := case when p_repository is null then v_session.repository else public.qorpera_coding_repository_served(v_session, p_repository) end;\n'
			|| E'	if p_repository is not null and v_asked is null then\n'
			|| E'		raise exception ''coding repository is unavailable to this session'' using errcode = ''42501'';\n	end if;\n'
			|| E'	if not exists (\n		select 1 from public.qorpera_profile_staff as staff',
		'repository_grant.repository = v_session.repository and repository_grant.enabled', 'repository_grant.repository = v_asked and repository_grant.enabled',
		'then lower((v_session.repository ->> ''owner'') || ''/'' || (v_session.repository ->> ''name''))', 'then lower((v_asked ->> ''owner'') || ''/'' || (v_asked ->> ''name''))',
		'''workerId'',v_worker.id,''repository'',v_session.repository,', '''workerId'',v_worker.id,''repository'',v_asked,'];
	v_names constant text[] := array[
		E'		''secretNames'', v_secret_names);', E'		''secretNames'', v_secret_names) || public.qorpera_thread_secret_names(v_session, v_owner_user_id);'];
	v_definition text;
	v_count integer;
begin
	v_definition := pg_get_functiondef(v_old);
	for v_at in 1 .. array_length(v_environment, 1) by 2 loop
		v_count := (length(v_definition) - length(replace(v_definition, v_environment[v_at], ''))) / length(v_environment[v_at]);
		if v_count <> 1 then raise exception '20261001526000 anchor found % time(s): %', v_count, left(v_environment[v_at], 80); end if;
		v_definition := replace(v_definition, v_environment[v_at], v_environment[v_at + 1]);
	end loop;
	execute format('drop function %s', v_old);
	execute v_definition;
	v_definition := pg_get_functiondef(v_context);
	v_count := (length(v_definition) - length(replace(v_definition, v_names[1], ''))) / length(v_names[1]);
	if v_count <> 1 then raise exception '20261001526000 anchor found % time(s): %', v_count, left(v_names[1], 80); end if;
	execute replace(v_definition, v_names[1], v_names[2]);
end $$;

revoke all on function public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text),
	public.qorpera_coding_repository_served(public.qorpera_coding_sessions,text), public.qorpera_coding_secrets_of(public.qorpera_coding_sessions,uuid,text),
	public.qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid), public.qorpera_thread_reaches(public.qorpera_threads) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text) to qorpera_secret_broker;
