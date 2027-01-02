create table public.qorpera_by_itself_file_facts (
	profile_id uuid not null references public.qorpera_by_itself_companies(profile_id) on delete cascade,
	reader text not null check (reader ~ '^built-files/[1-9][0-9]{0,5}$'),
	sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
	piece integer not null check (piece >= 1 and piece <= pieces),
	pieces integer not null check (pieces between 1 and 64),
	held jsonb not null check (jsonb_typeof(held) = 'object' and octet_length(held::text) <= 393216),
	read_at timestamptz not null default clock_timestamp(),
	primary key (profile_id, reader, sha256, piece)
);
create index qorpera_by_itself_file_facts_old on public.qorpera_by_itself_file_facts(profile_id, read_at);
comment on table public.qorpera_by_itself_file_facts is
	'20261001561000: what the platform read in one built file when it was built, by its content and by the version of the reader. Only for companies that are named, only for the platform, and nothing acts on it.';
alter table public.qorpera_by_itself_file_facts enable row level security;
revoke all on public.qorpera_by_itself_file_facts from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_by_itself_verdicts
	add column built_before text check (built_before ~ '^[0-9a-f]{64}$'),
	add column built_after text check (built_after ~ '^[0-9a-f]{64}$');
comment on column public.qorpera_by_itself_verdicts.built_after is
	'20261001561000: the built files the facts were judged on. What goes live by itself is these files and no others.';

create function public.qorpera_by_itself_to_read(p_build_id uuid, p_reader text, p_sha256 text[])
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_profile uuid;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform reads here' using errcode = '42501'; end if;
	select build.profile_id into v_profile from public.qorpera_surface_preview_builds as build join public.qorpera_by_itself_companies as company on company.profile_id = build.profile_id
	where build.id = p_build_id and build.state in ('running', 'built');
	if v_profile is null or coalesce(cardinality(p_sha256), 0) not between 1 and 1500 then return '{"read":[]}'; end if;
	update public.qorpera_by_itself_file_facts as known set read_at = clock_timestamp()
	where known.profile_id = v_profile and known.reader = p_reader and known.sha256 = any (p_sha256) and not known.held ? 'unread' and known.read_at < clock_timestamp() - interval '1 day';
	return jsonb_build_object('read', (select coalesce(jsonb_agg(distinct asked.sha256), '[]') from unnest(p_sha256) as asked(sha256) where asked.sha256 ~ '^[0-9a-f]{64}$'
		and (select count(*) = max(known.pieces) from public.qorpera_by_itself_file_facts as known where known.profile_id = v_profile and known.reader = p_reader and known.sha256 = asked.sha256
			and not (known.held ? 'unread' and known.read_at < clock_timestamp() - interval '1 day')) is not true));
end $$;

create function public.qorpera_by_itself_keeps(p_build_id uuid, p_reader text, p_sha256 text, p_piece integer, p_pieces integer, p_held jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_profile uuid;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform writes here' using errcode = '42501'; end if;
	select build.profile_id into v_profile from public.qorpera_surface_preview_builds as build join public.qorpera_by_itself_companies as company on company.profile_id = build.profile_id
	where build.id = p_build_id and build.state in ('running', 'built');
	if v_profile is null or (select count(*) from public.qorpera_by_itself_file_facts as known where known.profile_id = v_profile) >= 10000 then return '{"kept":false}'; end if;
	delete from public.qorpera_by_itself_file_facts as old where old.profile_id = v_profile and old.reader = p_reader and old.sha256 = p_sha256 and (old.pieces is distinct from p_pieces or old.held ? 'unread');
	insert into public.qorpera_by_itself_file_facts(profile_id, reader, sha256, piece, pieces, held) values (v_profile, p_reader, p_sha256, p_piece, p_pieces, p_held) on conflict do nothing;
	return '{"kept":true}';
end $$;

create function public.qorpera_by_itself_upkeep(p_reader text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform looks after this' using errcode = '42501'; end if;
	delete from public.qorpera_by_itself_file_facts as old where old.read_at < clock_timestamp() - interval '14 days' or old.reader <> p_reader and old.read_at < clock_timestamp() - interval '1 day';
	delete from public.qorpera_by_itself_file_facts as old using (select kept.profile_id, kept.reader, kept.sha256, kept.piece, row_number() over (partition by kept.profile_id order by kept.read_at desc, kept.sha256, kept.piece) as place
			from public.qorpera_by_itself_file_facts as kept) as ranked
	where ranked.place > 8000 and (old.profile_id, old.reader, old.sha256, old.piece) = (ranked.profile_id, ranked.reader, ranked.sha256, ranked.piece);
	return jsonb_build_object('companies', (select coalesce(jsonb_agg(company.profile_id order by company.profile_id), '[]') from public.qorpera_by_itself_companies as company));
end $$;

create function public.qorpera_by_itself_built(p_verdict_id uuid, p_reader text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_verdict public.qorpera_by_itself_verdicts%rowtype;
	v_live public.qorpera_company_site_deployments%rowtype;
	v_shown public.qorpera_company_site_deployments%rowtype;
	v_built_at timestamptz;
	v_before jsonb;
	v_after jsonb;
	v_styles jsonb;
	v_same jsonb;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform asks here' using errcode = '42501'; end if;
	select verdict.* into v_verdict from public.qorpera_by_itself_verdicts as verdict where verdict.id = p_verdict_id and verdict.decided_at is null for update;
	if not found then raise exception 'There is no such verdict' using errcode = 'P0002'; end if;
	select live.* into v_live from public.qorpera_surfaces as surface join public.qorpera_company_sites as site on site.id = surface.site_id
		join public.qorpera_company_site_deployments as live on live.id = site.live_deployment_id where surface.id = v_verdict.surface_id and live.kind = 'static' and live.manifest_json ? 'files';
	select shown.* into v_shown from public.qorpera_surface_previews as preview join public.qorpera_surface_changes as change on change.id = v_verdict.change_id and change.head_sha = v_verdict.head_sha
		join public.qorpera_company_site_deployments as shown on shown.version_id = preview.site_version_id
	where preview.surface_id = v_verdict.surface_id and preview.selected_change_ids = array[v_verdict.change_id] and preview.status = 'ready' and public.qorpera_surface_preview_shows_now(preview)
		and shown.kind = 'static' and shown.manifest_json ? 'files' order by preview.updated_at desc, preview.id limit 1;
	select build.finished_at into v_built_at from public.qorpera_surface_preview_builds as build where build.surface_id = v_verdict.surface_id and build.manifest_sha256 = v_shown.manifest_sha256 order by build.finished_at desc nulls last limit 1;
	if v_live.id is not null then
		select coalesce(jsonb_object_agg(file.key, file.value ->> 'sha256'), '{}') into v_before from jsonb_each(v_live.manifest_json -> 'files') as file
		where file.value ->> 'sha256' is distinct from v_shown.manifest_json -> 'files' -> file.key ->> 'sha256';
	end if;
	if v_shown.id is not null then
		select coalesce(jsonb_object_agg(file.key, file.value ->> 'sha256') filter (where file.value ->> 'sha256' is distinct from v_live.manifest_json -> 'files' -> file.key ->> 'sha256'), '{}'),
			coalesce(jsonb_object_agg(file.key, file.value ->> 'sha256') filter (where file.key ~* '\.(css|html?)$'), '{}'),
			coalesce(jsonb_object_agg(file.key, file.value ->> 'sha256') filter (where file.key ~* '\.(html?|[cm]?js|svg|xht|xhtml|xml|xsl|xslt|mht|mhtml)$' and file.value ->> 'sha256' = v_live.manifest_json -> 'files' -> file.key ->> 'sha256'), '{}')
			into v_after, v_styles, v_same from jsonb_each(v_shown.manifest_json -> 'files') as file;
	end if;
	update public.qorpera_by_itself_verdicts set built_before = v_live.manifest_sha256, built_after = v_shown.manifest_sha256 where id = v_verdict.id;
	if (select count(*) from jsonb_object_keys(coalesce(v_before, '{}'))) + (select count(*) from jsonb_object_keys(coalesce(v_after, '{}'))) + (select count(*) from jsonb_object_keys(coalesce(v_styles, '{}'))) > 800 then
		return '{"tooMany":true}'; end if;
	return jsonb_build_object('environmentId', (select cofounder.environment_id from public.qorpera_company_cofounders as cofounder where cofounder.profile_id = v_verdict.profile_id limit 1),
		'same', case when (select count(*) from jsonb_object_keys(coalesce(v_same, '{}'))) <= 400 then coalesce(v_same, '{}') end,
		'steered', coalesce(nullif(v_live.manifest_json -> 'redirects', 'null'), '[]') <> '[]' or coalesce(nullif(v_shown.manifest_json -> 'redirects', 'null'), '[]') <> '[]',
		'before', v_before, 'after', v_after, 'styles', coalesce(v_styles, '{}'), 'builtSecondsAgo', floor(extract(epoch from clock_timestamp() - v_built_at)),
		'served', (select coalesce(jsonb_agg(part.name order by part.name), '[]') from unnest(array['redirects', 'headers', 'spa_fallback', 'not_found_page']) as part(name)
			where v_live.id is not null and v_shown.id is not null and coalesce(v_live.manifest_json -> part.name, 'null') is distinct from coalesce(v_shown.manifest_json -> part.name, 'null')));
end $$;

create function public.qorpera_by_itself_facts(p_verdict_id uuid, p_reader text, p_sha256 text, p_piece integer default 1)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform asks here' using errcode = '42501'; end if;
	return coalesce((select jsonb_build_object('pieces', known.pieces, 'held', known.held) from public.qorpera_by_itself_file_facts as known join public.qorpera_by_itself_verdicts as verdict on verdict.profile_id = known.profile_id
		where verdict.id = p_verdict_id and known.reader = p_reader and known.sha256 = p_sha256 and known.piece = p_piece
			and known.pieces = (select count(*) from public.qorpera_by_itself_file_facts as other where other.profile_id = known.profile_id and other.reader = known.reader and other.sha256 = known.sha256)), '{}');
end $$;

revoke all on function public.qorpera_by_itself_upkeep(text), public.qorpera_by_itself_to_read(uuid, text, text[]), public.qorpera_by_itself_keeps(uuid, text, text, integer, integer, jsonb), public.qorpera_by_itself_built(uuid, text), public.qorpera_by_itself_facts(uuid, text, text, integer)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_by_itself_upkeep(text), public.qorpera_by_itself_to_read(uuid, text, text[]), public.qorpera_by_itself_keeps(uuid, text, text, integer, integer, jsonb), public.qorpera_by_itself_built(uuid, text), public.qorpera_by_itself_facts(uuid, text, text, integer) to service_role;
