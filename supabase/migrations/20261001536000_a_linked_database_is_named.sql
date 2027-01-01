-- The preview of a thread's hand-in reads a linked company database only when somebody has named that database for agents:
-- when threads were switched on, or later. Any other is left out and told on the preview and to the thread.

do $$
begin
	if to_regprocedure('public.qorpera_runs_a_threads_work(uuid,uuid)') is null then
		raise exception '20261001536000 stands on 20261001534000_preview_of_a_thread' using errcode = '55000'; end if;
	if to_regclass('public.qorpera_thread_databases') is not null then
		raise exception '20261001536000_a_linked_database_is_named is already applied' using errcode = '55000'; end if;
end $$;

create table public.qorpera_thread_databases (
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	database text not null check (char_length(database) between 1 and 63),
	seen_at timestamptz not null default clock_timestamp(),
	named_at timestamptz,
	named_by text check (char_length(named_by) between 1 and 80),
	primary key (profile_id, database),
	check ((named_at is null) = (named_by is null))
);
comment on table public.qorpera_thread_databases is
	'The company databases its apps are linked to, and who named each for agents. One nobody has named is read by no preview of a thread''s hand-in.';
alter table public.qorpera_thread_databases enable row level security;
revoke all on public.qorpera_thread_databases from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_company_site_deployments add column database_not_named text check (char_length(database_not_named) between 1 and 63);
comment on column public.qorpera_company_site_deployments.database_not_named is
	'The linked database its last start went without, because nobody has named it for agents. Null when it went without none.';

create function public.qorpera_threads_databases_not_named(p_profile_id uuid)
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(distinct linked.database order by linked.database), '{}') from public.qorpera_threads_linked_databases(p_profile_id) as linked
	where not exists (select 1 from public.qorpera_thread_databases as known where known.profile_id = p_profile_id and known.database = linked.database and known.named_at is not null)
$$;

create function public.qorpera_name_thread_database(p_profile_id uuid, p_database text, p_read_by text)
returns text[] language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_database constant text := btrim(p_database); v_by constant text := left(btrim(p_read_by), 80);
begin
	if coalesce(v_by, '') = '' then raise exception 'Say who has looked at it' using errcode = '22023'; end if;
	perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.threads_from is not null for no key update;
	if not found then raise exception 'Threads are not on in this company. Its databases are named when they are switched on' using errcode = '55000'; end if;
	if not exists (select 1 from public.qorpera_threads_linked_databases(p_profile_id) as linked where linked.database = v_database) then
		raise exception 'No app of this company is linked to a database called %', coalesce(v_database, 'nothing') using errcode = '55000'; end if;
	if not v_database = any (public.qorpera_threads_databases_not_named(p_profile_id)) then raise exception '% is named already', v_database using errcode = '55000'; end if;
	insert into public.qorpera_thread_databases as known(profile_id, database, named_at, named_by) values (p_profile_id, v_database, clock_timestamp(), v_by)
	on conflict (profile_id, database) do update set named_at = excluded.named_at, named_by = excluded.named_by;
	return public.qorpera_threads_databases_not_named(p_profile_id);
end $$;

-- WHY: one that is linked no more falls out, or it would be read again one day without anybody having looked. A new one is told to the operator once, with the line that names it.
create function public.qorpera_thread_databases_looked_at()
returns void language plpgsql security definer set search_path = '' as $$
declare v_company uuid; v_new text;
begin
	for v_company in select company.profile_id from public.qorpera_fill_places_companies as company where company.threads_from is not null order by 1 loop
		begin
			delete from public.qorpera_thread_databases as known where known.profile_id = v_company and not exists (select 1 from public.qorpera_threads_linked_databases(v_company) as linked where linked.database = known.database);
			for v_new in insert into public.qorpera_thread_databases as known(profile_id, database) select distinct v_company, linked.database from public.qorpera_threads_linked_databases(v_company) as linked on conflict do nothing returning known.database loop
				raise warning 'qorpera_threads: the previews of the threads of company % do not read the database %, for nobody has named it for agents. Look at whose data it holds, then: select public.qorpera_name_thread_database(%, %, ''<who looked at it>'');', v_company, v_new, quote_literal(v_company), quote_literal(v_new);
			end loop;
		exception when others then raise warning 'The databases of company % were not looked at: % (%)', v_company, sqlerrm, sqlstate;
		end;
	end loop;
end $$;

create function public.qorpera_surface_preview_without_database(p_preview_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select deployment.database_not_named from public.qorpera_surface_previews as preview join public.qorpera_company_site_deployments as deployment on deployment.version_id = preview.site_version_id
	where preview.id = p_preview_id and preview.status = 'ready'
$$;

-- WHY: naming a database builds nothing anew, so a preview that stands goes on without it. This says which.
create function public.qorpera_threads_previews_still_without(p_profile_id uuid)
returns table (app text, preview text, database text) language sql stable security definer set search_path = '' as $$
	select surface.slug, preview.short_host_id, deployment.database_not_named from public.qorpera_surfaces as surface join public.qorpera_surface_previews as preview on preview.surface_id = surface.id and preview.status = 'ready' and preview.expires_at > clock_timestamp()
	join public.qorpera_company_site_deployments as deployment on deployment.version_id = preview.site_version_id
	where surface.profile_id = p_profile_id and exists (select 1 from public.qorpera_thread_databases as known where known.profile_id = p_profile_id and known.database = deployment.database_not_named and known.named_at is not null)
	order by 1, 2
$$;

create function public.qorpera_thread_preview_without_database(p_hand_in public.qorpera_thread_hand_ins)
returns text language sql stable security definer set search_path = '' as $$
	select public.qorpera_surface_preview_without_database(preview.id) from public.qorpera_surface_previews as preview
	where preview.surface_id = p_hand_in.surface_id and p_hand_in.change_id = any (preview.selected_change_ids) and preview.status = 'ready' and preview.created_at > p_hand_in.asked_at
		and p_hand_in.state in ('trying', 'sent_back', 'waiting', 'landing')
	order by preview.updated_at desc limit 1
$$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_switch_threads_on(uuid,text[],text,text[])', E'\tperform set_config(''qorpera.threads_looked_at'', p_profile_id::text, true);\n', E'\tdelete from public.qorpera_thread_databases where profile_id = p_profile_id;\n'
			|| E'\tinsert into public.qorpera_thread_databases(profile_id, database, named_at, named_by) select distinct p_profile_id, given.name, v_now, v_by from unnest(p_databases_read) as given(name);\n'
			|| E'\tperform set_config(''qorpera.threads_looked_at'', p_profile_id::text, true);\n'],
		array['public.qorpera_surface_claim_due_automations(integer)', E'\tperform public.qorpera_thread_secrets_looked_at();\n', E'\tperform public.qorpera_thread_secrets_looked_at();\n\tperform public.qorpera_thread_databases_looked_at();\n'],
		-- WHY: an older program would sign in all the same, and an older database does not know the word. So the settings say that there is a rule, and only who has read that says it knows it.
		array['public.qorpera_surface_site_runtime_config(uuid)', E'''linkedDatabaseName'', v_site.linked_database_name,', E'''linkedDatabaseName'', v_site.linked_database_name, ''threadDatabaseRule'', true,'],
		array['public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean)', E'p_check_public_promote boolean DEFAULT false)', E'p_check_public_promote boolean DEFAULT false, p_knows_thread_database boolean DEFAULT false)'],
		-- WHY: the answer says which database, and not only which one not. Who linked another in between would else have it read unnamed.
		array['public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean)', E'\tv_now timestamptz := clock_timestamp();\n', E'\tv_now timestamptz := clock_timestamp();\n\tv_thread_database jsonb;\n'],
		array['public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean)', E'\tperform public.qorpera_code_site_prune(v_site.id);\n', E'\tif v_kind <> ''static'' and not coalesce(p_promote_live, false) and not coalesce(p_check_public_promote, false) and public.qorpera_runs_a_threads_work(v_site.id, v_dep.id) then\n'
			|| E'\t\tselect jsonb_build_object(''reads'', case when named.yes then v_site.linked_database_name end, ''notNamed'', case when not named.yes then v_site.linked_database_name end) into v_thread_database\n'
			|| E'\t\tfrom (select exists (select 1 from public.qorpera_thread_databases as known where known.profile_id = v_site.profile_id and known.database = v_site.linked_database_name and known.named_at is not null) as yes) as named;\n'
			|| E'\t\tif not coalesce(p_knows_thread_database, false) then\n'
			|| E'\t\t\tif v_thread_database ->> ''notNamed'' is not null then\n'
			|| E'\t\t\t\traise exception ''This preview cannot be built here yet. The program on this machine does not know which databases the preview of an agent''''s work may read, and nobody has named % for agents'', v_thread_database ->> ''notNamed'' using errcode = ''55000''; end if;\n'
			|| E'\t\t\tv_thread_database := null;\n'
			|| E'\t\tend if;\n'
			|| E'\tend if;\n'
			|| E'\tupdate public.qorpera_company_site_deployments set database_not_named = v_thread_database ->> ''notNamed'' where id = v_dep.id and database_not_named is distinct from v_thread_database ->> ''notNamed'';\n'
			|| E'\tperform public.qorpera_code_site_prune(v_site.id);\n'],
		array['public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean)', E'''deploymentState'', v_dep.state\n\t);', E'''deploymentState'', v_dep.state\n\t) || case when v_thread_database is null then ''{}''::jsonb else jsonb_build_object(''threadDatabase'', v_thread_database) end;'],
		array['public.qorpera_get_surface_workspace(uuid)', E'''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id)', E'''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(v_cmp_preview.id)'],
		array['public.qorpera_get_surface_workspace(uuid)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(v_preview.id)'],
		array['public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)', E'''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id)', E'''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(v_cmp_preview.id)'],
		array['public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(v_preview.id)'],
		array['public.qorpera_select_surface_track_preview(uuid,uuid,uuid[],text)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)', E'''startedWithout'', public.qorpera_surface_preview_without(v_preview.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(v_preview.id)'],
		array['public.qorpera_surface_preview_kept_frame(public.qorpera_surface_previews,uuid,public.qorpera_company_sites)', E'''startedWithout'', public.qorpera_surface_preview_without(kept.id),', E'''startedWithout'', public.qorpera_surface_preview_without(kept.id), ''startedWithoutDatabase'', public.qorpera_surface_preview_without_database(kept.id),'],
		array['public.qorpera_thread_hand_in_keys(uuid)', E'''previewWithout'', public.qorpera_thread_preview_without(hand_in),', E'''previewWithout'', public.qorpera_thread_preview_without(hand_in), ''previewWithoutDatabase'', public.qorpera_thread_preview_without_database(hand_in),']];
	v_done jsonb := '{}';
	v_definition text;
	v_name text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_name := v_patches[v_i][1];
		v_definition := coalesce(v_done ->> v_name, pg_get_functiondef(v_name::regprocedure));
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001536000 does not know % any more (%)', v_name, v_i; end if;
		v_done := v_done || jsonb_build_object(v_name, replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]));
	end loop;
	drop function public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean);
	for v_name, v_definition in select known.key, known.value from jsonb_each_text(v_done) as known loop execute v_definition; end loop;
end $$;

revoke all on function public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean,boolean) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean,boolean) to service_role;
revoke all on function public.qorpera_threads_databases_not_named(uuid), public.qorpera_name_thread_database(uuid,text,text), public.qorpera_thread_databases_looked_at(), public.qorpera_surface_preview_without_database(uuid), public.qorpera_threads_previews_still_without(uuid),
	public.qorpera_thread_preview_without_database(public.qorpera_thread_hand_ins) from public, anon, authenticated, service_role, qorpera_secret_broker;
