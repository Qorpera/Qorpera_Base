set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_repository_of(text)') is null or to_regclass('public.qorpera_github_autosyncs') is null then
		raise exception '20261001563000 needs 20260930956000 and 20261001010000' using errcode = '55000'; end if;
	if to_regclass('public.qorpera_own_instructions') is not null then
		raise exception '20261001563000_own_instructions is already applied' using errcode = '55000'; end if;
end $$;

create table public.qorpera_own_instructions (
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	repository text not null check (char_length(repository) between 3 and 300),
	follows boolean not null default true,
	changed_by_user_id uuid references auth.users(id) on delete set null,
	changed_at timestamptz,
	base_sha text check (base_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
	files text[] not null default '{}' check (cardinality(files) <= 40),
	seen_at timestamptz,
	landed_unasked_at timestamptz,
	primary key (profile_id, repository)
);
alter table public.qorpera_own_instructions enable row level security;
revoke all on public.qorpera_own_instructions from public, anon, authenticated, service_role, qorpera_secret_broker;
comment on table public.qorpera_own_instructions is
	'20261001563000: the CLAUDE.md or AGENTS.md a repository holds, as the last session to read them found them, whether sessions follow them, and when work first went live in that repository without a member''s yes.';

create function public.qorpera_own_instructions_rule(p_profile_id uuid, p_repository text)
returns text language sql stable security definer set search_path = '' as $$
	select case
		when not exists (select 1 from public.qorpera_surfaces as surface where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo'
			and surface.status <> 'archived' and public.qorpera_surface_repository_of(surface.repository_key) = p_repository) then 'no_page'
		when exists (select 1 from public.qorpera_surfaces as surface where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo'
			and surface.status <> 'archived' and surface.applies_directly and public.qorpera_surface_repository_of(surface.repository_key) = p_repository)
			or exists (select 1 from public.qorpera_own_instructions as own where own.profile_id = p_profile_id and own.repository = p_repository and own.landed_unasked_at is not null) then 'nobody_said_yes'
		when exists (select 1 from public.qorpera_own_instructions as own where own.profile_id = p_profile_id and own.repository = p_repository and not own.follows) then 'switched_off'
		else 'follows' end
$$;

create function public.qorpera_own_instructions_landed_unasked() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
	insert into public.qorpera_own_instructions as own(profile_id, repository, landed_unasked_at)
	select surface.profile_id, public.qorpera_surface_repository_of(surface.repository_key), clock_timestamp()
	from public.qorpera_surfaces as surface join public.qorpera_surface_sessions as session on session.id = new.session_id and session.applies_directly
	where surface.id = new.surface_id and surface.source_kind = 'code_repo' and public.qorpera_surface_repository_of(surface.repository_key) is not null
	on conflict (profile_id, repository) do update set landed_unasked_at = coalesce(own.landed_unasked_at, excluded.landed_unasked_at);
	return null;
end $$;
create trigger qorpera_own_instructions_landed_unasked after insert or update of status on public.qorpera_surface_changes
	for each row when (new.status = 'merged') execute function public.qorpera_own_instructions_landed_unasked();

insert into public.qorpera_own_instructions(profile_id, repository, landed_unasked_at)
select surface.profile_id, public.qorpera_surface_repository_of(surface.repository_key), min(coalesce(change.resolved_at, change.created_at))
from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as session on session.id = change.session_id and session.applies_directly
join public.qorpera_surfaces as surface on surface.id = change.surface_id and surface.source_kind = 'code_repo'
where change.status = 'merged' and public.qorpera_surface_repository_of(surface.repository_key) is not null
group by 1, 2;

create function public.qorpera_own_instructions_seen(p_profile_id uuid, p_repository text, p_base_sha text, p_seen jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if p_base_sha is null or jsonb_typeof(p_seen) is distinct from 'object' or p_seen - array['baseSha', 'files'] <> '{}'::jsonb or p_seen ->> 'baseSha' is distinct from p_base_sha
		or jsonb_typeof(p_seen -> 'files') is distinct from 'array' or jsonb_array_length(p_seen -> 'files') > 40
		or exists (select 1 from jsonb_array_elements(p_seen -> 'files') as file(value) where jsonb_typeof(file.value) <> 'string'
			or char_length(file.value #>> '{}') not between 1 and 300 or file.value #>> '{}' ~ '[[:cntrl:]]') then
		raise exception 'What was read of a repository''s own instructions is invalid' using errcode = '22023'; end if;
	insert into public.qorpera_own_instructions as own(profile_id, repository, base_sha, files, seen_at)
	values (p_profile_id, p_repository, p_base_sha, array(select jsonb_array_elements_text(p_seen -> 'files')), clock_timestamp())
	on conflict (profile_id, repository) do update set base_sha = excluded.base_sha, files = excluded.files, seen_at = excluded.seen_at;
end $$;

create function public.qorpera_coding_own_instructions(p_binding jsonb, p_seen jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_coding constant jsonb := public.qorpera_authorize_coding_turn(p_binding) -> 'coding';
	v_session public.qorpera_coding_sessions%rowtype;
	v_repository text;
	v_rule text;
begin
	select * into v_session from public.qorpera_coding_sessions where worker_id = (v_coding ->> 'workerId')::uuid;
	v_repository := public.qorpera_surface_repository_of((v_session.repository ->> 'owner') || '/' || (v_session.repository ->> 'name'));
	v_rule := case when v_repository is null then 'no_page' else public.qorpera_own_instructions_rule(v_session.profile_id, v_repository) end;
	if p_seen is not null and v_rule = 'follows' then
		perform public.qorpera_own_instructions_seen(v_session.profile_id, v_repository, v_coding ->> 'baseSha', p_seen);
	end if;
	return jsonb_build_object('schema', 'qorpera.own-instructions/v1', 'rule', v_rule);
end $$;

create function public.qorpera_own_instructions_json(p_surface public.qorpera_surfaces)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('schema', 'qorpera.own-instructions/v1', 'surfaceId', p_surface.id, 'repository', known.repository,
		'rule', case when known.repository is null then 'no_page' else public.qorpera_own_instructions_rule(p_surface.profile_id, known.repository) end,
		'files', to_jsonb(coalesce(own.files, '{}')), 'baseSha', own.base_sha, 'seenAt', own.seen_at, 'changedAt', own.changed_at,
		'fromGitHub', exists (select 1 from public.qorpera_github_autosyncs as sync where sync.profile_id = p_surface.profile_id and sync.state = 'on'
			and lower(sync.owner || '/' || sync.name) = known.repository),
		'sharedWith', (select coalesce(jsonb_agg(left(other.title, 160) order by other.sort_order, other.created_at, other.id), '[]') from public.qorpera_surfaces as other
			where other.profile_id = p_surface.profile_id and other.id <> p_surface.id and other.source_kind = 'code_repo' and other.status <> 'archived'
				and public.qorpera_surface_repository_of(other.repository_key) = known.repository),
		'changedBy', (select member.display_name from public.qorpera_profile_members as member where member.profile_id = p_surface.profile_id and member.user_id = own.changed_by_user_id))
	from (select case when p_surface.source_kind = 'code_repo' then public.qorpera_surface_repository_of(p_surface.repository_key) end as repository) as known
	left join public.qorpera_own_instructions as own on own.profile_id = p_surface.profile_id and own.repository = known.repository
$$;

create function public.qorpera_read_own_instructions(p_surface_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_surface public.qorpera_surfaces%rowtype;
begin
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	if not found then raise exception 'Surface not found' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_surface.profile_id);
	return public.qorpera_own_instructions_json(v_surface);
end $$;

create function public.qorpera_follow_own_instructions(p_surface_id uuid, p_follows boolean)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_surface public.qorpera_surfaces%rowtype; v_user uuid; v_repository text;
begin
	if p_follows is null then raise exception 'Say whether they are followed' using errcode = '22023'; end if;
	select * into v_surface from public.qorpera_surfaces where id = p_surface_id;
	if not found then raise exception 'Surface not found' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_surface.profile_id, true);
	if p_follows and not exists (select 1 from public.qorpera_profile_members as member
		where member.profile_id = v_surface.profile_id and member.user_id = v_user and member.role in ('owner', 'admin')) then
		raise exception 'Only an owner or an admin switches them on again' using errcode = '42501'; end if;
	v_repository := case when v_surface.source_kind = 'code_repo' then public.qorpera_surface_repository_of(v_surface.repository_key) end;
	if v_repository is null then raise exception 'This page has no repository' using errcode = '22023'; end if;
	insert into public.qorpera_own_instructions as own(profile_id, repository, follows, changed_by_user_id, changed_at)
	values (v_surface.profile_id, v_repository, p_follows, v_user, clock_timestamp())
	on conflict (profile_id, repository) do update set follows = excluded.follows, changed_by_user_id = excluded.changed_by_user_id, changed_at = excluded.changed_at;
	return public.qorpera_own_instructions_json(v_surface);
end $$;

revoke all on function public.qorpera_own_instructions_landed_unasked(), public.qorpera_own_instructions_seen(uuid, text, text, jsonb), public.qorpera_own_instructions_rule(uuid, text), public.qorpera_own_instructions_json(public.qorpera_surfaces),
	public.qorpera_coding_own_instructions(jsonb, jsonb), public.qorpera_read_own_instructions(uuid), public.qorpera_follow_own_instructions(uuid, boolean)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_coding_own_instructions(jsonb, jsonb) to service_role;
grant execute on function public.qorpera_read_own_instructions(uuid), public.qorpera_follow_own_instructions(uuid, boolean) to authenticated;
insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_coding_own_instructions', 'binding');
