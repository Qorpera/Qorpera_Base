begin;

set local lock_timeout = '3s';

do $$ begin
	if exists (select 1 from information_schema.columns where table_schema = 'public'
		and table_name = 'qorpera_coding_executors' and column_name = 'enrolled_at') then
		raise exception 'Code care holder one of two (20260930957000) is already applied';
	end if;
	if to_regprocedure('public.qorpera_github_autosync_queue_pull(uuid,text)') is null then
		raise exception 'Code care holder one of two (20260930957000) needs GitHub auto-sync (20260930956000)';
	end if;
end $$;

create function pg_temp.c957_patch(p_target regprocedure, p_pattern text, p_replacement text, p_expected integer)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	select count(*) into v_found from regexp_matches(v_definition, p_pattern, 'g');
	if v_found <> p_expected then
		raise exception '20260930957000 pattern found % time(s) in %, expected %', v_found, p_target, p_expected; end if;
	execute regexp_replace(v_definition, p_pattern, p_replacement, 'g');
end $$;

alter table public.qorpera_coding_executors add column enrolled_at timestamptz;

update public.qorpera_coding_executors executor
set enrolled_at = coalesce((select min(machine.created_at) from public.qorpera_coding_machines machine
	where machine.environment_id = executor.environment_id and machine.owner = executor.owner), now());

alter table public.qorpera_coding_executors
	alter column enrolled_at set default clock_timestamp(),
	alter column enrolled_at set not null;

create function public.qorpera_code_care_holder_owner(p_environment_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select executor.owner from public.qorpera_coding_executors executor
	where executor.environment_id = p_environment_id and executor.enabled
	order by executor.nas_machine_id_sha256 is null, executor.enrolled_at, executor.owner collate "C"
	limit 1
$$;

create or replace function public.qorpera_code_care_holder(p_environment_id uuid, p_owner text, p_machine_id_sha256 text)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select executor.nas_machine_id_sha256 = p_machine_id_sha256
		from public.qorpera_coding_executors executor
		where executor.environment_id = p_environment_id and executor.owner = p_owner and executor.enabled
			and executor.owner = public.qorpera_code_care_holder_owner(p_environment_id)), false)
$$;

select pg_temp.c957_patch(target::regprocedure,
	'\(\s*select count\(\*\) from public\.qorpera_coding_executors executor\s+where executor\.environment_id = ([a-z_]+(\.[a-z_]+)?) and executor\.enabled\s*\) <> 1',
	'public.qorpera_code_care_holder_owner(\1) is null', expected)
from (values
	('public.qorpera_folder_request_code_undo(jsonb,jsonb)', 1),
	('public.qorpera_request_code_download(uuid,text,text,text)', 1),
	('public.qorpera_code_import_ask(uuid,uuid,text,text,jsonb,boolean,text,uuid,uuid,uuid)', 1),
	('public.qorpera_folder_code_query(jsonb,jsonb)', 1),
	('public.qorpera_folder_code_lifecycle(jsonb,jsonb)', 3),
	('public.qorpera_folder_request_code_undo_v2(jsonb,jsonb)', 1)
) patches(target, expected);

select pg_temp.c957_patch(
	'public.qorpera_authorize_code_import_fetch(uuid,text,uuid,uuid,text)'::regprocedure,
	'\(select count\(\*\) from public\.qorpera_coding_executors executor\s+where executor\.environment_id = v_request\.environment_id and executor\.enabled\) <> 1',
	'public.qorpera_code_care_holder_owner(v_request.environment_id) is distinct from p_executor_owner', 1);

revoke all on function public.qorpera_code_care_holder_owner(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_code_care_holder(uuid, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

drop function pg_temp.c957_patch(regprocedure, text, text, integer);

commit;
