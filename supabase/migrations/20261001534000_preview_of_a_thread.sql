-- The preview of a thread's hand-in runs what the thread wrote before anybody has looked, so it starts with those of the
-- app's secrets only that are released for agents. Beside the yes stands what the live app gets. And where a stranger
-- could not try a part without a key, the hand-in goes on to a person with that written on it.

do $$
begin
	if to_regprocedure('public.qorpera_release_thread_secret(uuid,text,text)') is null then
		raise exception '20261001534000 stands on 20261001532000_threads_on_after_a_look' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_runs_a_threads_work(uuid,uuid)') is not null then
		raise exception '20261001534000_preview_of_a_thread is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_company_site_deployments add column secrets_not_released text[] check (cardinality(secrets_not_released) between 1 and 512), add column preview_ids uuid[];
comment on column public.qorpera_company_site_deployments.preview_ids is
	'The previews it was registered for, as long as they exist. Null when nobody knows for which.';
comment on column public.qorpera_company_site_deployments.secrets_not_released is
	'The names its last start went without, because nobody has released them for agents. Null when nothing was kept back.';
alter table public.qorpera_thread_hand_ins add column untried jsonb check (jsonb_typeof(untried -> 'parts') = 'array' and jsonb_typeof(untried -> 'saw') = 'string');
comment on column public.qorpera_thread_hand_ins.untried is
	'{parts, saw}: what a stranger could not try, each part with the secret it needs, and what the stranger said. Such a hand-in is neither tried nor failed, and only a person lets it go live.';

do $$
declare v_name text; v_kinds text[];
begin
	select known.conname, (select array_agg(kind.value[1] order by kind.place) from regexp_matches(pg_get_constraintdef(known.oid), '''([a-z_]+)''', 'g') with ordinality as kind(value, place)) into strict v_name, v_kinds
	from pg_constraint as known where known.conrelid = 'public.qorpera_thread_entries'::regclass and known.contype = 'c' and pg_get_constraintdef(known.oid) like '%not_landed%';
	execute format('alter table public.qorpera_thread_entries drop constraint %I, add constraint %I check (kind in (%s))', v_name, v_name,
		(select string_agg(quote_literal(kind.name), ', ' order by kind.place) from unnest(v_kinds || array['untried']) with ordinality as kind(name, place)));
end $$;

create function public.qorpera_secret_released_for_agents(p_secret_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_secrets as known join public.qorpera_cloud_secrets as secret on secret.id = known.secret_id and secret.current_version = known.released_version
		where known.secret_id = p_secret_id)
$$;

-- WHY: what a deployment runs is known by the previews it was registered for. Without them, or for a build without a deployment, it may be any work of a thread there, also one dropped while it ran. Only what has landed has had a yes.
create function public.qorpera_runs_a_threads_work(p_site_id uuid, p_deployment_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	with threads as (
		select session.id, session.surface_id from public.qorpera_surfaces as surface join public.qorpera_surface_sessions as session on session.surface_id = surface.id
		where surface.site_id = p_site_id and (session.thread_id is not null or session.origin_kind = 'thread')
	), tied as (
		select preview.id, preview.selected_change_ids from public.qorpera_company_site_deployments as deployment join public.qorpera_surface_previews as preview on preview.id = any (deployment.preview_ids)
		where deployment.id = p_deployment_id and deployment.site_id = p_site_id
	)
	select exists (select 1 from threads) and case when exists (select 1 from tied)
		then exists (select 1 from tied cross join lateral unnest(tied.selected_change_ids) as selected(id) left join public.qorpera_surface_changes as change on change.id = selected.id
			where change.id is null or change.status <> 'merged' and change.session_id in (select threads.id from threads))
		else exists (select 1 from threads join public.qorpera_surface_changes as change on change.session_id = threads.id where change.status <> 'merged' and (change.status <> 'discarded'
			or coalesce(change.resolved_at, 'infinity') >= coalesce((select deployment.created_at from public.qorpera_company_site_deployments as deployment where deployment.id = p_deployment_id and deployment.site_id = p_site_id), '-infinity'))) end
$$;

create function public.qorpera_threads_linked_databases(p_profile_id uuid)
returns table (app text, database text) language sql stable security definer set search_path = '' as $$
	select surface.slug, site.linked_database_name from public.qorpera_surfaces as surface join public.qorpera_company_sites as site on site.id = surface.site_id
	where surface.profile_id = p_profile_id and surface.status = 'active' and surface.source_kind = 'code_repo' and site.linked_database_name is not null and site.taken_down_at is null
	order by 1, 2
$$;

create function public.qorpera_surface_secret_names(p_surface_id uuid)
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(distinct upper(secret.secret_name)), '{}') from public.qorpera_surfaces as surface join public.qorpera_cloud_secrets as secret on secret.profile_id = surface.profile_id
	where surface.id = p_surface_id and secret.connector_id = 'environment' and secret.owner_kind = 'company' and secret.status = 'active'
		and (exists (select 1 from public.qorpera_app_secret_grants as given where given.secret_id = secret.id and given.site_id = surface.site_id and given.status = 'active')
			or exists (select 1 from public.qorpera_coding_environment_grants as given where given.secret_id = secret.id and given.repository = public.qorpera_thread_repository_name(surface) and given.status = 'active'))
$$;

create function public.qorpera_stranger_keys(p_stranger public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('keys', to_jsonb(known.names)) from public.qorpera_thread_hand_ins as hand_in cross join lateral public.qorpera_surface_secret_names(hand_in.surface_id) as known(names)
		where hand_in.session_id = p_stranger.tries_session_id and not p_stranger.origin_ref ? 'looksAt' and known.names <> '{}'), '{}')
$$;

-- WHY: null when this is no such answer. A name that is no secret of the thing hides nothing, so the stranger has to try that part.
create function public.qorpera_stranger_could_not_try(p_stranger public.qorpera_surface_sessions, p_checks jsonb, out parts jsonb, out wrong text)
language plpgsql stable security definer set search_path = '' as $$
declare v_keys constant jsonb := public.qorpera_stranger_keys(p_stranger) -> 'keys';
begin
	if v_keys is null or p_checks ->> 'status' is distinct from 'skipped' or nullif(btrim(p_checks ->> 'summary'), '') is null or jsonb_typeof(p_checks -> 'untried') is distinct from 'array' then return; end if;
	if jsonb_array_length(p_checks -> 'untried') > 4 or exists (select 1 from jsonb_array_elements(p_checks -> 'untried') as said(value)
		where jsonb_typeof(said.value) <> 'object' or said.value - array['part', 'needs'] <> '{}' or jsonb_typeof(said.value -> 'part') is distinct from 'string' or jsonb_typeof(said.value -> 'needs') is distinct from 'string'
			or char_length(btrim(said.value ->> 'part')) not between 1 and 80 or said.value ->> 'part' ~ '[[:cntrl:]]') then return; end if;
	select string_agg(distinct said.value ->> 'needs', ', ') into wrong from jsonb_array_elements(p_checks -> 'untried') as said(value) where not v_keys ? (said.value ->> 'needs');
	if wrong is null then
		select jsonb_agg(jsonb_build_object('part', btrim(said.value ->> 'part'), 'needs', said.value ->> 'needs') order by said.place) into parts from jsonb_array_elements(p_checks -> 'untried') with ordinality as said(value, place); end if;
end $$;

create function public.qorpera_untried_parts(p_parts jsonb)
returns text language sql immutable set search_path = '' as $$
	select string_agg((untried.value ->> 'part') || ' (needs ' || (untried.value ->> 'needs') || ')', ', ' order by untried.place) from jsonb_array_elements(p_parts) with ordinality as untried(value, place)
$$;

create function public.qorpera_surface_preview_without(p_preview_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select to_jsonb(deployment.secrets_not_released) from public.qorpera_surface_previews as preview join public.qorpera_company_site_deployments as deployment on deployment.version_id = preview.site_version_id
	where preview.id = p_preview_id and preview.status = 'ready'
$$;

create function public.qorpera_thread_preview_without(p_hand_in public.qorpera_thread_hand_ins)
returns jsonb language sql stable security definer set search_path = '' as $$
	select public.qorpera_surface_preview_without(preview.id) from public.qorpera_surface_previews as preview
	where preview.surface_id = p_hand_in.surface_id and p_hand_in.change_id = any (preview.selected_change_ids) and preview.status = 'ready' and preview.created_at > p_hand_in.asked_at
		and p_hand_in.state in ('trying', 'sent_back', 'waiting', 'landing')
	order by preview.updated_at desc limit 1
$$;

create function public.qorpera_surface_live_gets(p_surface public.qorpera_surfaces)
returns jsonb language sql stable security definer set search_path = '' as $$
	with given as (
		select upper(secret.secret_name) as name, known.id, known.created_at, known.issued_by_agent, known.issued_by_user_id, known.status = 'active' and secret.status = 'active' as counts, greatest(known.created_at, known.revoked_at, secret.revoked_at,
				(select version.created_at from public.qorpera_cloud_secret_versions as version where version.secret_id = secret.id and version.version = secret.current_version)) as moved_at
		from public.qorpera_app_secret_grants as known join public.qorpera_cloud_secrets as secret on secret.id = known.secret_id
		where known.profile_id = p_surface.profile_id and known.site_id = p_surface.site_id and known.scope = 'runtime' and known.target_env = 'prod' and secret.owner_kind = 'company' and secret.connector_id = 'environment'
	), yes as (
		select max(job.created_at) as at from public.qorpera_surface_jobs as job where job.surface_id = p_surface.id and job.kind = 'land_change' and job.payload ->> 'directApply' is distinct from 'true'
	), said as (
		select (select coalesce(jsonb_agg(jsonb_build_object('name', given.name, 'by', case when not given.issued_by_agent then jsonb_build_object('kind', 'member', 'name', public.qorpera_threads_member_name(p_surface.profile_id, given.issued_by_user_id))
				else jsonb_build_object('kind', coalesce((select case when event.operation_id = 'surface_session_grant' then 'session' end from public.qorpera_cloud_secret_audit_events as event where event.profile_id = p_surface.profile_id
					and event.created_at between given.created_at - interval '1 minute' and given.created_at + interval '1 minute' and event.grant_id = given.id and event.event_type = 'app_secret_agent_grant_issued' limit 1), 'agent')) end) order by given.name), '[]')
				from given where given.counts) as secrets,
			yes.at is not null and not exists (select 1 from given where given.moved_at > yes.at) as same from yes
	)
	select case when said.secrets <> '[]' or exists (select 1 from given, yes where given.moved_at > yes.at) then jsonb_build_object('secrets', said.secrets, 'sameAsLastYes', said.same) end from said
$$;

create function public.qorpera_thread_hand_in_keys(p_hand_in_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_strip_nulls(jsonb_build_object('untried', hand_in.untried, 'previewWithout', public.qorpera_thread_preview_without(hand_in),
		'liveGets', case when hand_in.state in ('waiting', 'landing') then public.qorpera_surface_live_gets(surface) end))
	from public.qorpera_thread_hand_ins as hand_in join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id where hand_in.id = p_hand_in_id
$$;

do $$
declare
	v_patches constant text[][] := array[
		-- WHY: left out and not refused. A refusal makes the whole preview fail, and then nobody sees the work.
		array['public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)', E'\tv_grant_id uuid;\n', E'\tv_grant_id uuid;\n\tv_kept_back text[];\n'],
		array['public.qorpera_authorize_app_secrets(uuid,text,uuid,text,text,text,text,uuid)', E'\t\tfor share of secret\n\t) as chosen;\n', E'\t\tfor share of secret\n\t) as chosen;\n'
			|| E'\tif p_target_env = ''dev'' then\n'
			|| E'\t\tif public.qorpera_runs_a_threads_work(v_site.id, p_deployment_id) then\n'
			|| E'\t\t\tselect array_agg(distinct upper(secret.secret_name) order by upper(secret.secret_name)) into v_kept_back from public.qorpera_cloud_secrets as secret\n'
			|| E'\t\t\twhere secret.id = any(v_secret_ids) and not public.qorpera_secret_released_for_agents(secret.id);\n'
			|| E'\t\t\tv_secret_ids := array(select known.id from unnest(v_secret_ids) as known(id) where public.qorpera_secret_released_for_agents(known.id));\n'
			|| E'\t\tend if;\n'
			|| E'\t\tupdate public.qorpera_company_site_deployments set secrets_not_released = v_kept_back where id = p_deployment_id and p_scope = ''runtime'' and secrets_not_released is distinct from v_kept_back;\n'
			|| E'\tend if;\n'],
		-- WHY: the executor names the preview in the title it gives, and that short name exists once in an app. What goes live has a title somebody wrote.
		array['public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean)', E'\tif v_surface.preview_mode in (''static_site'', ''app_proxy'') then\n', E'\tif not coalesce(p_promote_live, false) and not coalesce(p_check_public_promote, false) then\n'
			|| E'\t\tupdate public.qorpera_company_site_deployments set preview_ids = case when exists (select 1 from public.qorpera_surface_previews as preview where preview.surface_id = p_surface_id and ''Preview '' || preview.short_host_id = p_title)\n'
			|| E'\t\t\tthen array(select preview.id from public.qorpera_surface_previews as preview where preview.surface_id = p_surface_id and (preview.id = any (v_dep.preview_ids) or ''Preview '' || preview.short_host_id = p_title)) end where id = v_dep.id;\n'
			|| E'\tend if;\n\tif v_surface.preview_mode in (''static_site'', ''app_proxy'') then\n'],
		array['public.qorpera_get_surface_workspace(uuid)', E'''errorDetail'', v_cmp_preview.error_detail', E'''errorDetail'', v_cmp_preview.error_detail, ''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id)'],
		array['public.qorpera_get_surface_workspace(uuid)', E'''errorDetail'', v_preview.error_detail', E'''errorDetail'', v_preview.error_detail, ''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)'],
		array['public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)', E'''errorDetail'', v_cmp_preview.error_detail', E'''errorDetail'', v_cmp_preview.error_detail, ''startedWithout'', public.qorpera_surface_preview_without(v_cmp_preview.id)'],
		array['public.qorpera_set_preview_selection(uuid,uuid[],uuid,uuid[],text)', E'''errorDetail'', v_preview.error_detail', E'''errorDetail'', v_preview.error_detail, ''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)'],
		array['public.qorpera_select_surface_track_preview(uuid,uuid,uuid[],text)', E'''errorDetail'', v_preview.error_detail', E'''errorDetail'', v_preview.error_detail, ''startedWithout'', public.qorpera_surface_preview_without(v_preview.id)'],
		array['public.qorpera_surface_preview_kept_frame(public.qorpera_surface_previews,uuid,public.qorpera_company_sites)', E'''previewId'', kept.id,', E'''previewId'', kept.id, ''startedWithout'', public.qorpera_surface_preview_without(kept.id),'],
		array['public.qorpera_threads_secrets_seen(uuid)', E'where given.secret_id = secret.id and given.status = ''active''))', E'where given.secret_id = secret.id and given.status = ''active'')\n'
			|| E'\t\tor secret.owner_kind = ''company'' and exists (select 1 from public.qorpera_app_secret_grants as given join public.qorpera_surfaces as surface on surface.site_id = given.site_id and surface.status = ''active'' and surface.source_kind = ''code_repo''\n'
			|| E'\t\t\twhere given.secret_id = secret.id and given.status = ''active'' and given.target_env = ''dev''))'],
		array['public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)', E'(p_checks_summary - array[''status'', ', E'(p_checks_summary - array[''untried'', ''status'', '],
		array['public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)', E'\tupdate public.qorpera_surface_sessions\n\tset\n\t\tcurrent_activity =', E'\tif p_checks_summary ? ''untried'' then\n'
			|| E'\t\tselect told.parts, told.wrong into v_untried, v_wrong from public.qorpera_stranger_could_not_try(v_session, p_checks_summary) as told;\n'
			|| E'\t\tif v_wrong is not null then raise exception ''% is no secret of this app, so its absence hides nothing. Try that part, or say what you saw'', v_wrong using errcode = ''22023''; end if;\n'
			|| E'\t\tif v_untried is null then raise exception ''What could not be tried goes with the status skipped, from a stranger who tries the work of a thread: one to four parts, each with the key it needs, and a summary of what works'' using errcode = ''22023''; end if;\n'
			|| E'\tend if;\n\n\tupdate public.qorpera_surface_sessions\n\tset\n\t\tcurrent_activity ='],
		array['public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)', E'\tv_now timestamptz := clock_timestamp();\n', E'\tv_now timestamptz := clock_timestamp();\n\tv_untried jsonb;\n\tv_wrong text;\n'],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)', E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'')', E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'') || public.qorpera_stranger_keys(p_session)'],
		array['public.qorpera_stranger_ended()', E'\t\tthen new.checks_summary ->> ''status'' end;\n', E'\t\tthen new.checks_summary ->> ''status'' end;\n\tv_untried constant jsonb := case when new.state in (''ready'', ''completed'') then (select told.parts from public.qorpera_stranger_could_not_try(new, new.checks_summary) as told) end;\n'],
		array['public.qorpera_stranger_ended()', E'\tif v_answer = ''passed'' and new.origin_ref -> ''triesWork''', E'\tif (v_answer = ''passed'' or v_untried is not null) and new.origin_ref -> ''triesWork'''],
		-- WHY: it stays unproven and leaves the list, where somebody else would take it up again while this waits for a yes.
		array['public.qorpera_stranger_ended()', E'\telsif v_answer = ''passed'' then\n', E'\telsif v_untried is not null then\n'
			|| E'\t\tinsert into public.qorpera_to_prove_hand_ins(session_id, untried) values (v_session.id, true) on conflict (session_id) do update set shown_entry_id = null, untried = true, said_at = clock_timestamp();\n'
			|| E'\t\tupdate public.qorpera_thread_hand_ins set untried = jsonb_build_object(''parts'', v_untried, ''saw'', v_saw) where session_id = v_session.id;\n'
			|| E'\t\tupdate public.qorpera_to_prove set place = ''drawer'', last_seen = left(''Nobody could try '' || public.qorpera_untried_parts(v_untried) || ''. '' || v_saw, 500), updated_at = clock_timestamp() where id = new.to_prove_id and place = ''list'';\n'
			|| E'\t\tinsert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)\n'
			|| E'\t\tvalues (v_session.profile_id, v_session.id, ''system'', left(''A stranger could not try '' || public.qorpera_untried_parts(v_untried) || ''. Everything else works. '' || v_saw, 1500));\n'
			|| E'\t\tupdate public.qorpera_surface_sessions set state = ''ready'', updated_at = clock_timestamp() where id = v_session.id;\n'
			|| E'\telsif v_answer = ''passed'' then\n'],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'\tif v_state = ''waiting'' and v_hand_in.state <> ''landing'' then\n\t\tselect nullif(', E'\tif v_state = ''waiting'' and v_hand_in.state <> ''landing'' and v_hand_in.untried is null then\n\t\tselect nullif('],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'when ''waiting'' then case when v_hand_in.state = ''landing'' then ''not_landed'' else ''passed'' end else v_state end, case v_state', E'when ''waiting'' then case when v_hand_in.state = ''landing'' then ''not_landed'' when v_hand_in.untried is not null then ''untried'' else ''passed'' end else v_state end, case v_state'],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'|| coalesce('' A stranger tried it, and it works: '' || v_news, '''')', E'|| coalesce('' A stranger tried it, and it works: '' || v_news, '''')\n'
			|| E'\t\t\t|| coalesce('' A stranger could not try '' || public.qorpera_untried_parts(v_hand_in.untried -> ''parts'') || ''. Everything else works: '' || (v_hand_in.untried ->> ''saw''), '''')'],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'\tif v_state = ''waiting'' and v_hand_in.state <> ''landing'' then\n\t\tupdate public.qorpera_thread_hand_ins set held', E'\tif v_state = ''waiting'' and v_hand_in.state <> ''landing'' and v_hand_in.untried is null then\n\t\tupdate public.qorpera_thread_hand_ins set held'],
		array['public.qorpera_thread_hand_in_checked(uuid,uuid,uuid,jsonb)', E'head_sha = p_checked ->> ''headSha'', state = ''waiting'',', E'head_sha = p_checked ->> ''headSha'', state = ''waiting'', untried = null,'],
		array['public.qorpera_read_thread(uuid,bigint,integer)', E'and hand_in.state not in (''asked'', ''trying'') order by', E'and hand_in.state not in (''asked'', ''trying'') and hand_in.untried is null order by'],
		array['public.qorpera_read_thread(uuid,bigint,integer)', E'''changedAt'', public.qorpera_thread_time(hand_in.changed_at))\n', E'''changedAt'', public.qorpera_thread_time(hand_in.changed_at)) || public.qorpera_thread_hand_in_keys(hand_in.id)\n'],
		array['public.qorpera_thread_turn(jsonb)', E'''says'', hand_in.says, ''lastWord'', hand_in.last_word) order by', E'''says'', hand_in.says, ''lastWord'', hand_in.last_word) || (public.qorpera_thread_hand_in_keys(hand_in.id) - array[''untried'', ''liveGets'']) order by'],
		array['public.qorpera_switch_threads_on(uuid,text[],text)', E'p_names_read text[], p_read_by text)', E'p_names_read text[], p_read_by text, p_databases_read text[] default ''{}'')'],
		array['public.qorpera_switch_threads_on(uuid,text[],text)', E'\tv_not_there text;\n', E'\tv_not_there text;\n\tv_linked text;\n'],
		array['public.qorpera_switch_threads_on(uuid,text[],text)', E'\tdelete from public.qorpera_thread_secrets where', E'\tselect string_agg(linked.app || '' reads '' || linked.database, '', '') into v_linked from public.qorpera_threads_linked_databases(p_profile_id) as linked where linked.database <> all (coalesce(p_databases_read, ''{}''));\n'
			|| E'\tselect string_agg(given.name, '', '' order by given.name) into v_not_there from unnest(p_databases_read) as given(name) where given.name not in (select linked.database from public.qorpera_threads_linked_databases(p_profile_id) as linked);\n'
			|| E'\tif v_linked is not null or v_not_there is not null then\n'
			|| E'\t\traise exception ''Threads stay off. % Look again at the databases the previews of this company''''s threads read.'', concat_ws('' '', ''You have not read: '' || v_linked || ''.'', ''Linked to no app, or not any more: '' || v_not_there || ''.'') using errcode = ''55000''; end if;\n'
			|| E'\tdelete from public.qorpera_thread_secrets where']];
	v_wishes constant text[][] := array[
		array['public.qorpera_thread_stranger_says(public.qorpera_surface_sessions,jsonb)', E'coalesce(p_checks ->> ''status'', '''') not in (''passed'', ''failed''))', E'not p_checks ? ''untried'' and coalesce(p_checks ->> ''status'', '''') not in (''passed'', ''failed''))'],
		-- WHY: a wish that is not met sends the work back, also when a part could not be tried.
		array['public.qorpera_thread_stranger_says(public.qorpera_surface_sessions,jsonb)', E'if v_not is not null and p_checks ->> ''status'' in (''passed'', ''failed'') then\n\t\tp_checks := p_checks ||', E'if v_not is not null and (p_checks ? ''untried'' or p_checks ->> ''status'' in (''passed'', ''failed'')) then\n\t\tp_checks := (p_checks - ''untried'') ||']];
	v_all constant text[][] := case when to_regprocedure('public.qorpera_thread_stranger_says(public.qorpera_surface_sessions,jsonb)') is null then v_patches else v_patches || v_wishes end;
	v_done jsonb := '{}';
	v_definition text;
	v_name text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_all, 1) loop
		v_name := v_all[v_i][1];
		v_definition := coalesce(v_done ->> v_name, pg_get_functiondef(v_name::regprocedure));
		if (char_length(v_definition) - char_length(replace(v_definition, v_all[v_i][2], ''))) / char_length(v_all[v_i][2]) <> 1 then
			raise exception '20261001534000 does not know % any more (%)', v_name, v_i; end if;
		v_done := v_done || jsonb_build_object(v_name, replace(v_definition, v_all[v_i][2], v_all[v_i][3]));
	end loop;
	drop function public.qorpera_switch_threads_on(uuid, text[], text);
	for v_name, v_definition in select known.key, known.value from jsonb_each_text(v_done) as known loop execute v_definition; end loop;
end $$;

revoke all on function public.qorpera_secret_released_for_agents(uuid), public.qorpera_runs_a_threads_work(uuid,uuid), public.qorpera_surface_preview_without(uuid), public.qorpera_threads_linked_databases(uuid), public.qorpera_surface_secret_names(uuid),
	public.qorpera_stranger_keys(public.qorpera_surface_sessions), public.qorpera_stranger_could_not_try(public.qorpera_surface_sessions,jsonb), public.qorpera_untried_parts(jsonb), public.qorpera_thread_preview_without(public.qorpera_thread_hand_ins), public.qorpera_surface_live_gets(public.qorpera_surfaces),
	public.qorpera_thread_hand_in_keys(uuid), public.qorpera_switch_threads_on(uuid,text[],text,text[]) from public, anon, authenticated, service_role, qorpera_secret_broker;
