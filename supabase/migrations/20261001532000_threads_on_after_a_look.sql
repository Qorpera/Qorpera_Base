set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_switch_threads_on(uuid,text[],text)') is not null then
		raise exception '20261001532000_threads_on_after_a_look is already applied'; end if;
	if to_regprocedure('public.qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid)') is null then
		raise exception '20261001532000 needs 20261001526000'; end if;
	if md5((select known.prosrc from pg_proc as known where known.oid = 'public.qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid)'::regprocedure)) <> '0a41be9c9e9e7502a7c1a01b2528d42b' then
		raise exception '20261001532000 does not know qorpera_thread_secret_names any more'; end if;
end $$;

-- WHY: by the secret and its version, and not by its name alone. Somebody read what this one is for; another one that comes under the same name, or another value behind it, was read by nobody.
create table public.qorpera_thread_secrets (
	secret_id uuid primary key references public.qorpera_cloud_secrets(id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	name text not null check (char_length(name) between 1 and 64),
	seen_at timestamptz not null default clock_timestamp(),
	seen_version bigint not null check (seen_version >= 1),
	released_version bigint check (released_version >= 1),
	released_at timestamptz,
	released_by text check (char_length(btrim(released_by)) between 1 and 80),
	check (num_nulls(released_at, released_by, released_version) in (0, 3))
);
create index qorpera_thread_secrets_company on public.qorpera_thread_secrets(profile_id);
alter table public.qorpera_thread_secrets enable row level security;
revoke all on public.qorpera_thread_secrets from public, anon, authenticated, service_role, qorpera_secret_broker;
comment on table public.qorpera_thread_secrets is
	'20261001532000: the secrets that the threads of a company could see, and who released which of them for agents, and when. One that is not released is given to no thread.';
create constraint trigger qorpera_live_hint after insert or update or delete on public.qorpera_thread_secrets deferrable initially deferred
	for each row execute function public.qorpera_live_hint_internal('threads');

-- WHY: a thread runs commands of its own, and with a mail provider's key it writes to people outside past every check. The list may be longer than what one shell would get, and never shorter.
create function public.qorpera_threads_secrets_seen(p_profile_id uuid)
returns table (secret_id uuid, name text, owner_user_id uuid, version bigint) language sql stable security definer set search_path = '' as $$
	with company as (
		select known.profile_id, known.environment_id from public.qorpera_company_cofounders as known where known.profile_id = p_profile_id
	), payer as (
		select pulse.owner_user_id as user_id from public.qorpera_surface_automations as pulse where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse'
		union select thread.payer_user_id from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.state <> 'ended'
	)
	select secret.id, upper(secret.secret_name), secret.owner_user_id, secret.current_version from company join public.qorpera_cloud_secrets as secret on secret.profile_id = company.profile_id and secret.environment_id = company.environment_id
	where secret.connector_id = 'environment' and secret.status = 'active' and (secret.owner_kind = 'member' and secret.owner_user_id in (select payer.user_id from payer)
		or secret.owner_kind = 'company' and exists (select 1 from public.qorpera_coding_environment_grants as given where given.secret_id = secret.id and given.status = 'active'))
$$;

create function public.qorpera_threads_secret_names(p_profile_id uuid)
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(distinct seen.name order by seen.name), '{}') from public.qorpera_threads_secrets_seen(p_profile_id) as seen
$$;

create function public.qorpera_threads_secrets_not_released(p_profile_id uuid)
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(distinct seen.name order by seen.name), '{}') from public.qorpera_threads_secrets_seen(p_profile_id) as seen
	where not exists (select 1 from public.qorpera_thread_secrets as known where known.secret_id = seen.secret_id and known.released_version = seen.version)
$$;

create function public.qorpera_coding_secret_released(p_session public.qorpera_coding_sessions, p_secret_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select not public.qorpera_thread_worker(p_session.worker_id)
		or exists (select 1 from public.qorpera_thread_secrets as known join public.qorpera_cloud_secrets as secret on secret.id = known.secret_id and secret.current_version = known.released_version
			where known.secret_id = p_secret_id and known.profile_id = p_session.profile_id)
$$;

create function public.qorpera_thread_run(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$ select coalesce(public.qorpera_thread_worker((public.qorpera_run_worker(p_run_id)).id), false) $$;

-- WHY: somebody signed in to them for their own work, and with a mail or a customer service behind one a thread would write to people outside. There is no release for them yet, so a thread has none.
create function public.qorpera_thread_connections_kept_back(p_session public.qorpera_coding_sessions, p_owner_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_agg(distinct sign_in.origin order by sign_in.origin) from public.qorpera_coding_mcp_sign_ins as sign_in join public.qorpera_cloud_secrets as secret on secret.id = sign_in.secret_id and secret.connector_id = 'mcp' and secret.status = 'active'
	where secret.profile_id = p_session.profile_id and secret.environment_id = p_session.environment_id and (secret.owner_kind = 'company' or secret.owner_kind = 'member' and secret.owner_user_id = p_owner_user_id)
$$;

create function public.qorpera_switch_threads_on(p_profile_id uuid, p_names_read text[], p_read_by text)
returns timestamptz language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_company public.qorpera_fill_places_companies%rowtype;
	v_read constant text[] := (select coalesce(array_agg(distinct upper(btrim(given.name)) order by upper(btrim(given.name))), '{}') from unnest(p_names_read) as given(name) where btrim(given.name) <> '');
	v_by constant text := left(btrim(p_read_by), 80);
	v_now constant timestamptz := clock_timestamp();
	v_list jsonb;
	v_seen text[];
	v_not_read text;
	v_not_there text;
begin
	if p_names_read is null then raise exception 'Hand in the names of the secrets you have read, or an empty list when there are none' using errcode = '22023'; end if;
	if coalesce(v_by, '') = '' then raise exception 'Say who has read them' using errcode = '22023'; end if;
	select company.* into v_company from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	if not found or v_company.sentences_by is distinct from 'session' then raise exception 'This company is not prepared for threads' using errcode = '55000'; end if;
	if v_company.threads_from is not null then raise exception 'Threads are on in this company already, since %', v_company.threads_from using errcode = '55000'; end if;
	-- WHY: read once. What is compared is what is released, and a secret that comes in this very moment is released by nobody.
	select coalesce(jsonb_agg(to_jsonb(seen)), '[]'), coalesce(array_agg(distinct seen.name), '{}') into v_list, v_seen from public.qorpera_threads_secrets_seen(p_profile_id) as seen;
	select string_agg(name, ', ' order by name) into v_not_read from (select unnest(v_seen) except select unnest(v_read)) as more(name);
	select string_agg(name, ', ' order by name) into v_not_there from (select unnest(v_read) except select unnest(v_seen)) as gone(name);
	if v_not_read is not null or v_not_there is not null then
		raise exception 'Threads stay off. % Look again at what this company''s threads can see.', concat_ws(' ', 'You have not read: ' || v_not_read || '.', 'Not there, or not any more: ' || v_not_there || '.') using errcode = '55000'; end if;
	delete from public.qorpera_thread_secrets where profile_id = p_profile_id;
	insert into public.qorpera_thread_secrets(secret_id, profile_id, name, seen_at, seen_version, released_version, released_at, released_by)
	select listed.secret_id, p_profile_id, listed.name, v_now, listed.version, listed.version, v_now, v_by from jsonb_to_recordset(v_list) as listed(secret_id uuid, name text, version bigint);
	perform set_config('qorpera.threads_looked_at', p_profile_id::text, true);
	update public.qorpera_fill_places_companies set threads_from = v_now where profile_id = p_profile_id;
	perform set_config('qorpera.threads_looked_at', '', true);
	return v_now;
end $$;

create function public.qorpera_release_thread_secret(p_profile_id uuid, p_name text, p_read_by text)
returns text[] language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_name constant text := upper(btrim(p_name)); v_by constant text := left(btrim(p_read_by), 80);
begin
	if coalesce(v_by, '') = '' then raise exception 'Say who has read it' using errcode = '22023'; end if;
	perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.threads_from is not null for no key update;
	if not found then raise exception 'Threads are not on in this company. Its secrets are read when they are switched on' using errcode = '55000'; end if;
	if not v_name = any (public.qorpera_threads_secret_names(p_profile_id)) then
		raise exception 'The threads of this company see no secret called %', coalesce(v_name, 'nothing') using errcode = '55000'; end if;
	if not v_name = any (public.qorpera_threads_secrets_not_released(p_profile_id)) then raise exception '% is released already', v_name using errcode = '55000'; end if;
	insert into public.qorpera_thread_secrets as known(secret_id, profile_id, name, seen_version, released_version, released_at, released_by) select seen.secret_id, p_profile_id, seen.name, seen.version, seen.version, clock_timestamp(), v_by
	from public.qorpera_threads_secrets_seen(p_profile_id) as seen where seen.name = v_name
	on conflict (secret_id) do update set seen_version = excluded.seen_version, released_version = excluded.released_version, released_at = excluded.released_at, released_by = excluded.released_by
	where known.released_version is distinct from excluded.released_version;
	return public.qorpera_threads_secrets_not_released(p_profile_id);
end $$;

-- WHY: what is taken away falls out, or it would come back unread one day. What is new is told to the operator once, with the line that releases it.
create function public.qorpera_thread_secrets_looked_at()
returns void language plpgsql security definer set search_path = '' as $$
declare v_company uuid; v_new record;
begin
	for v_company in select company.profile_id from public.qorpera_fill_places_companies as company where company.threads_from is not null order by 1 loop
		begin
			delete from public.qorpera_thread_secrets as known where known.profile_id = v_company and not exists (select 1 from public.qorpera_threads_secrets_seen(v_company) as seen where seen.secret_id = known.secret_id);
			for v_new in with fresh as (insert into public.qorpera_thread_secrets as known(secret_id, profile_id, name, seen_version) select seen.secret_id, v_company, seen.name, seen.version from public.qorpera_threads_secrets_seen(v_company) as seen
					on conflict (secret_id) do update set seen_version = excluded.seen_version where known.seen_version < excluded.seen_version returning known.name, known.released_at is not null as changed)
				select distinct fresh.name, fresh.changed from fresh order by 1, 2 loop
				raise warning 'qorpera_threads: the threads of company % do not get the secret %, for %. Read what it is for, then: select public.qorpera_release_thread_secret(%, %, ''<who read it>'');', v_company, v_new.name,
					case when v_new.changed then 'its value has changed since somebody released it for agents' else 'nobody has released it for agents' end, quote_literal(v_company), quote_literal(v_new.name);
			end loop;
		exception when others then raise warning 'The secrets of company % were not looked at: % (%)', v_company, sqlerrm, sqlstate;
		end;
	end loop;
end $$;

-- WHY: a step that is only written down is left out on the evening it matters.
create function public.qorpera_threads_on_after_a_look()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if current_setting('qorpera.threads_looked_at', true) is distinct from new.profile_id::text then
		raise exception 'Threads are switched on with qorpera_switch_threads_on, and the names of the secrets they will see' using errcode = '55000'; end if;
	return new;
end $$;
create trigger qorpera_threads_on_after_a_look_new before insert on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null) execute function public.qorpera_threads_on_after_a_look();
create trigger qorpera_threads_on_after_a_look before update of threads_from on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null and old.threads_from is null) execute function public.qorpera_threads_on_after_a_look();

-- WHY: counted over every secret, released or not. A name that is two secrets stays two when one of them is kept back, or the work of one thing would run with the value of another.
create or replace function public.qorpera_thread_secret_names(p_session public.qorpera_coding_sessions, p_owner_user_id uuid)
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
		select named.repository, secret.name, secret.secret_id, public.qorpera_coding_secret_released(p_session, secret.secret_id) as released from (select distinct repository from things where granted) as named
		cross join lateral public.qorpera_coding_secrets_of(p_session, p_owner_user_id, named.repository) as secret
	),
	names as (select name, count(distinct secret_id) > 1 as differs, bool_and(released) as released from held group by name),
	home as (
		select secret.name, public.qorpera_coding_secret_released(p_session, secret.secret_id) as released from public.qorpera_coding_secrets_of(p_session, p_owner_user_id,
			lower((p_session.repository ->> 'owner') || '/' || (p_session.repository ->> 'name'))) as secret
		where secret.name not in (select name from names)
	),
	given as (select name from names where not differs and released union select name from home where released),
	kept as (select name from names where not released union select name from home where not released)
	select case when exists (select 1 from thread) then jsonb_build_object(
		'secretNames', (select coalesce(jsonb_agg(name order by name), '[]') from given),
		'threadSecrets', jsonb_build_object(
			'things', (select coalesce(jsonb_agg(jsonb_build_object('surfaceId', things.id, 'names',
					(select coalesce(jsonb_agg(held.name order by held.name), '[]') from held where held.repository = things.repository and held.released))
				order by things.sort_order, things.created_at, things.id), '[]') from things),
			'leftOut', (select coalesce(jsonb_agg(name order by name), '[]') from names where differs and released))
			|| (select case when count(*) > 0 then jsonb_build_object('notReleased', jsonb_agg(jsonb_build_object('name', kept.name, 'things', (select coalesce(jsonb_agg(things.id order by things.sort_order, things.created_at, things.id), '[]') from things
				where exists (select 1 from held where held.repository = things.repository and held.name = kept.name and not held.released))) order by kept.name)) else '{}' end from kept)
			|| (select case when back.origins is null then '{}' else jsonb_build_object('connectionsNotReleased', back.origins) end from (select public.qorpera_thread_connections_kept_back(p_session, p_owner_user_id) as origins) as back))
		else '{}' end
$$;

do $$
declare
	v_patches constant text[][] := array[
		-- WHY: the values follow the same rule as the names, also for the check of a hand-in, which runs what the thread has written.
		array['public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text)', E'\tv_asked jsonb; -- 20261001526000\n', E'\tv_asked jsonb; -- 20261001526000\n\tv_kept_back jsonb;\n'],
		array['public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text)', E'\t\tfor share of secret\n\t) as chosen;\n', E'\t\tfor share of secret\n\t) as chosen;\n'
			|| E'\tselect jsonb_agg(jsonb_build_object(''name'', upper(secret.secret_name), ''secretId'', secret.id) order by upper(secret.secret_name), secret.id) into v_kept_back\n'
			|| E'\tfrom public.qorpera_cloud_secrets as secret where secret.id = any(v_secret_ids) and not public.qorpera_coding_secret_released(v_session, secret.id);\n'
			|| E'\tv_secret_ids := array(select known.id from unnest(v_secret_ids) as known(id) where public.qorpera_coding_secret_released(v_session, known.id));\n'],
		array['public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text)', E'''secrets'',v_secrets,''maskSecrets'',v_mask_secrets\n\t);', E'''secrets'',v_secrets,''maskSecrets'',v_mask_secrets\n\t) || case when v_kept_back is null then ''{}''::jsonb else jsonb_build_object(''notReleased'', v_kept_back) end;'],
		array['public.qorpera_authorize_coding_mcp_sign_in(uuid,text,uuid,uuid,text,text)', E'\t\t\tand not public.qorpera_coding_stranger(v_session.surface_session_id)\n', E'\t\t\tand not public.qorpera_coding_stranger(v_session.surface_session_id) and not public.qorpera_thread_worker(v_session.worker_id)\n'],
		-- WHY: no tool of a thread asks for these, and the next one that does must not find them open.
		array['public.qorpera_list_native_connector_tools(jsonb)', E'and grant_row.staff_agent_id=v_run.staff_agent_id and grant_row.status=''active''\n\t\torder by', E'and grant_row.staff_agent_id=v_run.staff_agent_id and grant_row.status=''active'' and not public.qorpera_thread_run(v_run.id)\n\t\torder by'],
		array['public.qorpera_native_connector_locked_grant(jsonb,uuid)', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n\tif public.qorpera_thread_run(v_run.id) then raise exception ''The company''''s connections are not released for agents yet'' using errcode = ''42501''; end if;\n'],
		array['public.qorpera_company_account_call(uuid,text,jsonb,uuid,text,text,text,uuid)', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n\tif public.qorpera_thread_run(v_run.id) then raise exception ''The company''''s accounts are not released for agents yet'' using errcode = ''42501''; end if;\n'],
		array['public.qorpera_fill_company_account(uuid,text,jsonb,uuid,text,text)', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n', E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n\tif public.qorpera_thread_run(v_run.id) then raise exception ''The company''''s accounts are not released for agents yet'' using errcode = ''42501''; end if;\n'],
		array['public.qorpera_run_image_gemini_key(public.qorpera_execution_runs)', E'elsif v_worker.id is not null and v_worker.species = ''coding'' then\n', E'elsif v_worker.id is not null and v_worker.species = ''coding'' and not public.qorpera_thread_worker(v_worker.id) then\n'],
		-- WHY: what is built there is what the thread wrote, so its session proves nothing. Nobody asks with build or test yet.
		array['public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)', E'\t\t\t\t\tand cs.lease_until > clock_timestamp()\n', E'\t\t\t\t\tand cs.lease_until > clock_timestamp()\n\t\t\t\t\tand not public.qorpera_thread_worker(cs.worker_id)\n'],
		array['public.qorpera_surface_claim_due_automations(integer)', E'\tperform public.qorpera_threads_pass(v_now);\n', E'\tperform public.qorpera_thread_secrets_looked_at();\n\tperform public.qorpera_threads_pass(v_now);\n'],
		-- WHY: a member's own secret is theirs, so its name is shown to nobody else.
		array['public.qorpera_read_threads(uuid)', E'''places'', jsonb_build_object(''places'', ', E'''secretsNotReleased'', case when v_on then (select coalesce(jsonb_agg(jsonb_build_object(''name'', late.name, ''changed'', late.changed) order by late.name), ''[]'') from (\n'
			|| E'\t\t\tselect seen.name, bool_or(known.released_at is not null) as changed from public.qorpera_threads_secrets_seen(p_profile_id) as seen left join public.qorpera_thread_secrets as known on known.secret_id = seen.secret_id\n'
			|| E'\t\t\twhere known.released_version is distinct from seen.version and (seen.owner_user_id = v_user or seen.owner_user_id is null and public.qorpera_member_role(p_profile_id) in (''owner'', ''admin'')) group by seen.name) as late) else ''[]'' end,\n\t\t''places'', jsonb_build_object(''places'', ']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001532000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

revoke all on function public.qorpera_threads_secrets_seen(uuid), public.qorpera_threads_secret_names(uuid), public.qorpera_threads_secrets_not_released(uuid), public.qorpera_coding_secret_released(public.qorpera_coding_sessions,uuid),
	public.qorpera_switch_threads_on(uuid,text[],text), public.qorpera_release_thread_secret(uuid,text,text), public.qorpera_thread_secrets_looked_at(), public.qorpera_threads_on_after_a_look(),
	public.qorpera_thread_run(uuid), public.qorpera_thread_connections_kept_back(public.qorpera_coding_sessions,uuid),
	public.qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
