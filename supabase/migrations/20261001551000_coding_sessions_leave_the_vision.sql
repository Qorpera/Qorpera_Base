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

-- WHY: the platform saves what a page's change holds, and it may write where no session may. So a page's folder lies where a company keeps its own work.
create function public.qorpera_surface_folder_kept_out()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if split_part(public.qorpera_folder_key(btrim(new.folder_root, '/ ')), '/', 1) in ('qorperaos', 'code') then
		raise exception 'A page cannot show a folder in QorperaOS or code. Choose another folder for it' using errcode = '22023'; end if;
	return new;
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
