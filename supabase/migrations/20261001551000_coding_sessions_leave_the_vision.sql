set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_folder_coding_protected(text)') is null or public.qorpera_folder_coding_protected('qorperaos/interfaces') is not true then
		raise exception '20261001551000 stands on 20260930963000_folder_core_multixact_and_hot_path_perf' using errcode = '55000'; end if;
	if public.qorpera_folder_coding_protected('qorperaos/vision') then
		raise exception '20261001551000_coding_sessions_leave_the_vision is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: by their names these files tell an agent how to work, so what counts is where one stands: at or above the top of a repository it is the company's, below it part of its code. company/desk is the company's too.
create or replace function public.qorpera_folder_coding_protected(p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_key is null then return null; end if;
	if not starts_with(p_key, 'qorperaos/') then
		return (strpos(p_key, 'claude') > 0 or strpos(p_key, 'agents') > 0 or strpos(p_key, '.mcp.json') > 0)
			and case when p_key ~ '^code/company/desk/(main|worktrees)/' then p_key
				else regexp_replace(p_key, '^(code/[^/]+/[^/]+/(main|repo\.git|worktrees/[^/]+))/.*$', '\1') end
				~ '(^|/)(claude\.md|claude\.local\.md|agents\.md|agents\.override\.md|\.mcp\.json|\.claude)(/|$)';
	end if;
	return p_key in ('qorperaos/agents','qorperaos/rules','qorperaos/interfaces','qorperaos/vision','qorperaos/skills')
		or starts_with(p_key, 'qorperaos/agents/')
		or starts_with(p_key, 'qorperaos/rules/')
		or starts_with(p_key, 'qorperaos/interfaces/')
		or starts_with(p_key, 'qorperaos/vision/')
		or starts_with(p_key, 'qorperaos/skills/')
		or p_key ~ '^qorperaos/tables/[^/]+/table\.toml$';
end $$;
comment on function public.qorpera_folder_coding_protected(text) is
	'What a coding session reads and never writes (contract 5.6): agents, rules, interfaces, table definitions, the vision, skills, and the files that tell an agent how to work, everywhere but inside a repository other than company/desk.';

-- WHY: the platform saves what a page's change holds, and it may write where no session may. So a page's folder lies where a company keeps its own work. A page that is only named like another place gets a folder of its own.
create function public.qorpera_surface_folder_kept_out()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_key constant text := public.qorpera_folder_key(btrim(new.folder_root, '/ ')); v_n integer := 1;
begin
	if split_part(v_key, '/', 1) not in ('qorperaos', 'code', 'members', 'bank', 'hooks', 'digital-post') and v_key <> 'surfaces' and not coalesce(public.qorpera_folder_path_reserved(v_key), false) then return new; end if;
	if tg_op = 'INSERT' and v_key = public.qorpera_folder_key(new.slug) then
		new.folder_root := 'surfaces/' || new.slug;
		while exists (select 1 from public.qorpera_surfaces as page where page.profile_id = new.profile_id and public.qorpera_folder_key(btrim(page.folder_root, '/ ')) = public.qorpera_folder_key(new.folder_root)) loop
			v_n := v_n + 1;
			new.folder_root := format('surfaces/%s-%s', new.slug, v_n);
		end loop;
		return new;
	end if;
	raise exception 'A page cannot show the folder %. Choose another one, such as surfaces/%', left(btrim(new.folder_root), 100), new.slug using errcode = '22023';
end $$;
create trigger qorpera_surface_folder_kept_out before insert or update of folder_root on public.qorpera_surfaces
	for each row when (new.folder_root is not null) execute function public.qorpera_surface_folder_kept_out();

create function public.qorpera_surface_patch_for_members(p_folder_root text, p_patch jsonb)
returns text language sql immutable set search_path = '' as $$
	select min(op.value ->> 'path')
	from (select public.qorpera_folder_key(nullif(btrim(p_folder_root, '/ '), '')) as root) as page,
		jsonb_array_elements(case when jsonb_typeof(p_patch) = 'array' then p_patch when jsonb_typeof(p_patch -> 'ops') = 'array' then p_patch -> 'ops' else '[]' end) as op(value),
		lateral (select public.qorpera_folder_key(btrim(op.value ->> 'path', '/ ')) as key) as stands
	where public.qorpera_folder_coding_protected(coalesce(page.root || '/', '') || stands.key)
$$;
comment on function public.qorpera_surface_patch_for_members(text, jsonb) is
	'The first path in a page''s change that a coding session leaves to members (qorpera_folder_coding_protected), or null. A path may be written from the page''s folder or from the top.';

create function public.qorpera_surface_change_for_members()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_path text;
begin
	if tg_table_name = 'qorpera_surface_changes' then
		select public.qorpera_surface_patch_for_members(surface.folder_root, new.patch_manifest) into v_path
		from public.qorpera_surfaces as surface join public.qorpera_surface_sessions as session on session.id = new.session_id and session.applies_directly
		where surface.id = new.surface_id and new.kind = 'folder_patch';
	else
		select public.qorpera_surface_patch_for_members(surface.folder_root, new.reconciled_patch_manifest) into v_path
		from public.qorpera_surfaces as surface where surface.id = new.surface_id and surface.source_kind = 'folder' and surface.applies_directly;
	end if;
	if v_path is not null then
		raise exception '% is for members to decide, and a change of this page goes live without their yes. Leave it out and put the whole new text in your summary', left(v_path, 200) using errcode = '22023'; end if;
	return new;
end $$;
create trigger qorpera_surface_change_for_members before insert or update of patch_manifest on public.qorpera_surface_changes
	for each row when (new.patch_manifest is not null) execute function public.qorpera_surface_change_for_members();
create trigger qorpera_surface_change_for_members before insert or update of reconciled_patch_manifest on public.qorpera_surface_reconciliations
	for each row when (new.reconciled_patch_manifest is not null) execute function public.qorpera_surface_change_for_members();
revoke all on function public.qorpera_surface_folder_kept_out(), public.qorpera_surface_patch_for_members(text, jsonb), public.qorpera_surface_change_for_members()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

-- WHY: what was staged before this rule would still go live by itself. It is put aside with its reason, and its session can stage it anew without the file.
do $$
declare v_change record;
begin
	for v_change in select change.id, change.profile_id, change.session_id, change.title, public.qorpera_surface_patch_for_members(surface.folder_root, change.patch_manifest) as path
		from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as session on session.id = change.session_id and session.applies_directly join public.qorpera_surfaces as surface on surface.id = change.surface_id
		where change.kind = 'folder_patch' and change.status in ('staged', 'conflicted') and public.qorpera_surface_patch_for_members(surface.folder_root, change.patch_manifest) is not null loop
		update public.qorpera_surface_changes set status = 'discarded', discard_category = 'other', discard_reason = left(v_change.path, 200) || ' is for members to decide', resolved_at = clock_timestamp() where id = v_change.id;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body, change_id)
		values (v_change.profile_id, v_change.session_id, 'system', 'Discarded change: ' || v_change.title || ' (' || left(v_change.path, 200) || ' is for members to decide)', v_change.id);
		perform public.qorpera_evaluate_surface_session_lifecycle(v_change.session_id);
	end loop;
	update public.qorpera_surface_reconciliations as brought set expires_at = clock_timestamp() from public.qorpera_surfaces as surface
	where surface.id = brought.surface_id and surface.applies_directly and brought.expires_at > clock_timestamp() and public.qorpera_surface_patch_for_members(surface.folder_root, brought.reconciled_patch_manifest) is not null;
end $$;
