set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_folder_coding_protected(text)') is null or public.qorpera_folder_coding_protected('qorperaos/interfaces') is not true then
		raise exception '20261001551000 stands on 20260930963000_folder_core_multixact_and_hot_path_perf' using errcode = '55000'; end if;
	if public.qorpera_folder_coding_protected('qorperaos/vision') then
		raise exception '20261001551000_coding_sessions_leave_the_vision is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: a session takes such a file as instructions in whatever folder it reads, so they are closed everywhere but in an app's own repository. There they are the app's and change with its code; git's own folder may hold a branch of that name. company/desk is where threads start, and no app.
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
			and p_key ~ '(^|/)(claude\.md|claude\.local\.md|agents\.md|agents\.override\.md|\.mcp\.json|\.claude)(/|$)'
			and p_key !~ '^code/[^/]+/[^/]+/repo\.git/'
			and (starts_with(p_key, 'code/company/desk/') or p_key !~ '^code/[^/]+/[^/]+/(main|worktrees/[^/]+)/');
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
	'What a coding session reads and never writes (contract 5.6): agents, rules, interfaces, table definitions, the vision, skills, and the files that tell an agent how to work, everywhere but inside an app''s own repository.';
