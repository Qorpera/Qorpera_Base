set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_folder_roots') is not null then
		raise exception 'Folder core MultiXact and hot-path perf (20260930963000) is already applied';
	end if;
	if to_regclass('public.qorpera_folder_clocks') is null
		or to_regprocedure('public.qorpera_folder_commit(uuid,jsonb,text,jsonb,uuid,uuid)') is null
		or to_regprocedure('public.qorpera_folder_structured_lock(uuid,jsonb,smallint,smallint)') is null
		or to_regprocedure('public.qorpera_folder_lock_commit_rank(uuid,jsonb,smallint)') is null then
		raise exception 'Folder core MultiXact and hot-path perf (20260930963000) requires prior folder core migrations';
	end if;
end $$;

create temporary table fc_perf_before as
select p.oid, to_jsonb(p) - array['prosrc','prolang','provolatile','probin'] as fields
from pg_proc as p
where p.pronamespace = 'public'::regnamespace
	and p.oid in (
		'public.qorpera_folder_key(text)'::regprocedure,
		'public.qorpera_company_path_key(text)'::regprocedure,
		'public.qorpera_company_path_valid(text,boolean)'::regprocedure,
		'public.qorpera_os_relative(text)'::regprocedure,
		'public.qorpera_structured_path_kind(text)'::regprocedure,
		'public.qorpera_folder_ancestors(text)'::regprocedure,
		'public.qorpera_folder_under(text)'::regprocedure,
		'public.qorpera_folder_key_under(text,text)'::regprocedure,
		'public.qorpera_folder_parent_path(text)'::regprocedure,
		'public.qorpera_folder_path_reserved(text)'::regprocedure,
		'public.qorpera_folder_upload_scope(jsonb)'::regprocedure,
		'public.qorpera_folder_object_marked(uuid,text)'::regprocedure,
		'public.qorpera_folder_lock_clause(text)'::regprocedure,
		'public.qorpera_folder_change_set_sha256(jsonb)'::regprocedure,
		'public.qorpera_folder_entry_json(text,text,uuid,bigint,text,text,bigint,text,boolean,timestamptz)'::regprocedure,
		'public.qorpera_folder_hint_topic(uuid)'::regprocedure,
		'public.qorpera_folder_spelled_contents(text,jsonb)'::regprocedure,
		'public.qorpera_folder_unit_objects(uuid,uuid,jsonb)'::regprocedure,
		'public.qorpera_uuid_array_is_unique(uuid[])'::regprocedure,
		'public.qorpera_run_resumes_from_receipts(uuid)'::regprocedure,
		'public.qorpera_company_account_sponsor(uuid,uuid)'::regprocedure,
		'public.qorpera_starter_sponsor(uuid,uuid,uuid,uuid)'::regprocedure,
		'public.qorpera_folder_paths_resources(uuid,text[])'::regprocedure,
		'public.qorpera_company_state_entries(jsonb)'::regprocedure,
		'public.qorpera_company_state_unit_files(jsonb,text)'::regprocedure,
		'public.qorpera_company_state_seeded(text)'::regprocedure,
		'public.qorpera_folder_memory_request()'::regprocedure,
		'public.qorpera_folder_worker_request()'::regprocedure,
		'public.qorpera_listener_source(text)'::regprocedure,
		'public.qorpera_memory_message_erase_context(uuid,text)'::regprocedure,
		'public.qorpera_memory_message_erase_targets(uuid,text)'::regprocedure,
		'public.qorpera_folder_code_host_outside(jsonb,text)'::regprocedure,
		'public.qorpera_folder_coding_protected(text)'::regprocedure,
		'public.qorpera_sponsor_version_follows(uuid,bigint,bigint)'::regprocedure,
		'public.qorpera_folder_actor_subtree_allowed(uuid,uuid,jsonb,text,text,text)'::regprocedure,
		'public.qorpera_company_path_principal_allowed(uuid,public.qorpera_company_path_resources,text,uuid,text)'::regprocedure,
		'public.qorpera_execution_sponsor_available(public.qorpera_execution_runs)'::regprocedure,
		'public.qorpera_wake_ancestry(uuid,uuid,uuid,uuid)'::regprocedure,
		'public.qorpera_runtime_wake_policy_internal(uuid)'::regprocedure,
		'public.qorpera_folder_wake_authorized(public.qorpera_wake_occurrences)'::regprocedure,
		'public.qorpera_folder_run_resolve(uuid,uuid,jsonb)'::regprocedure,
		'public.qorpera_folder_structured_lock(uuid,jsonb,smallint,smallint)'::regprocedure,
		'public.qorpera_folder_lock_commit_rank(uuid,jsonb,smallint)'::regprocedure,
		'public.qorpera_folder_run_enter(uuid,uuid,jsonb,jsonb)'::regprocedure,
		'public.qorpera_folder_structured_targets(uuid,jsonb,jsonb)'::regprocedure,
		'public.qorpera_folder_structured_decide(uuid,jsonb,uuid,integer,jsonb,text,text)'::regprocedure,
		'public.qorpera_folder_structured_apply(uuid,uuid,integer,jsonb,text,text)'::regprocedure,
		'public.qorpera_folder_structured_review_class(uuid,jsonb,jsonb,text,text)'::regprocedure,
		'public.qorpera_folder_open_upload(uuid,jsonb,text)'::regprocedure,
		'public.qorpera_folder_list(uuid,jsonb,text,text,integer,boolean)'::regprocedure,
		'public.qorpera_folder_commit(uuid,jsonb,text,jsonb,uuid,uuid)'::regprocedure,
		'public.qorpera_append_company_operation(uuid,uuid,text,uuid,bigint,jsonb,uuid)'::regprocedure,
		'public.qorpera_folder_send_coworker_message(jsonb,uuid,text,text,boolean)'::regprocedure,
		'public.qorpera_run_allows_reasoning_effort(jsonb,public.qorpera_execution_runs)'::regprocedure,
		'public.qorpera_run_autonomous_authority(public.qorpera_execution_runs)'::regprocedure,
		'public.qorpera_folder_native_lease_current(uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,text)'::regprocedure,
		'public.qorpera_folder_native_run_current(jsonb)'::regprocedure,
		'public.qorpera_fence_native_context(uuid,jsonb,text[],jsonb)'::regprocedure,
		'public.qorpera_folder_read_actor(uuid,jsonb)'::regprocedure,
		'public.qorpera_folder_upload_actor(uuid,jsonb,boolean)'::regprocedure,
		'public.qorpera_folder_seal_upload(uuid,jsonb,uuid)'::regprocedure,
		'public.qorpera_folder_storage_usage_changed(text,public.qorpera_profile_objects,public.qorpera_profile_objects)'::regprocedure,
		'public.qorpera_folder_actor_rules(uuid,uuid,jsonb,text)'::regprocedure,
		'public.qorpera_folder_object_readable_state(uuid,uuid,jsonb,text)'::regprocedure,
		'public.qorpera_folder_actor_resource_allowed(uuid,jsonb,public.qorpera_company_path_resources,text)'::regprocedure
	);

create table public.qorpera_folder_roots (
	environment_id uuid primary key references public.qorpera_company_files(environment_id) on delete cascade
);
alter table public.qorpera_folder_roots enable row level security;
revoke all on public.qorpera_folder_roots from public, anon, authenticated, service_role;

insert into public.qorpera_folder_roots(environment_id)
select environment_id from public.qorpera_folder_clocks
on conflict do nothing;

create or replace function public.qorpera_folder_clocks_ensure_root()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
	insert into public.qorpera_folder_roots(environment_id)
	values (new.environment_id)
	on conflict do nothing;
	return new;
end $$;
revoke all on function public.qorpera_folder_clocks_ensure_root() from public, anon, authenticated, service_role;

create or replace function public.qorpera_folder_clocks_delete_root()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
	delete from public.qorpera_folder_roots where environment_id = old.environment_id;
	return old;
end $$;
revoke all on function public.qorpera_folder_clocks_delete_root() from public, anon, authenticated, service_role;

create trigger qorpera_folder_clocks_ensure_root_trg
before insert on public.qorpera_folder_clocks
for each row execute function public.qorpera_folder_clocks_ensure_root();

create trigger qorpera_folder_clocks_delete_root_trg
after delete on public.qorpera_folder_clocks
for each row execute function public.qorpera_folder_clocks_delete_root();

alter table public.qorpera_folder_clocks
	drop constraint qorpera_folder_clocks_environment_id_fkey,
	add constraint qorpera_folder_clocks_environment_id_fkey
		foreign key (environment_id) references public.qorpera_folder_roots(environment_id) on delete cascade;

do $$
declare
	v_fk record;
begin
	for v_fk in
		select n.nspname, c.relname, con.conname, pg_get_constraintdef(con.oid) as condef
		from pg_constraint con
		join pg_class c on c.oid = con.conrelid
		join pg_namespace n on n.oid = c.relnamespace
		where con.contype = 'f'
			and con.confrelid = 'public.qorpera_folder_clocks'::regclass
			and con.conrelid <> 'public.qorpera_folder_clocks'::regclass
		order by n.nspname, c.relname, con.conname
	loop
		if v_fk.condef <> 'FOREIGN KEY (environment_id) REFERENCES qorpera_folder_clocks(environment_id) ON DELETE CASCADE' then
			raise exception 'Unexpected FK on %.% (%): %', v_fk.nspname, v_fk.relname, v_fk.conname, v_fk.condef;
		end if;
		execute format(
			'alter table %I.%I drop constraint %I, add constraint %I foreign key (environment_id) references public.qorpera_folder_roots(environment_id) on delete cascade',
			v_fk.nspname, v_fk.relname, v_fk.conname, v_fk.conname
		);
	end loop;
end $$;

alter table public.qorpera_folder_clocks set (fillfactor = 50);
alter table public.qorpera_profile_operation_clocks set (fillfactor = 50);
alter table public.qorpera_folder_admissions set (fillfactor = 50);
alter table public.qorpera_folder_storage_usage set (fillfactor = 50);

create index if not exists qorpera_profile_staff_folder_commit
	on public.qorpera_profile_staff (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_company_rooms_folder_commit
	on public.qorpera_company_rooms (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_folder_connection_index_commit
	on public.qorpera_folder_connection_index (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_review_rules_folder_commit
	on public.qorpera_review_rules (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_runtime_agent_todos_folder_commit
	on public.qorpera_runtime_agent_todos (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_cloud_routines_folder_commit
	on public.qorpera_cloud_routines (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_folder_human_task_index_commit
	on public.qorpera_folder_human_task_index (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_folder_contact_index_commit
	on public.qorpera_folder_contact_index (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_runtime_workers_folder_commit
	on public.qorpera_runtime_workers (folder_environment_id, folder_commit_id)
	where folder_commit_id is not null;
create index if not exists qorpera_folder_table_index_commit
	on public.qorpera_folder_table_index (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_folder_hook_index_commit
	on public.qorpera_folder_hook_index (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_company_network_rules_commit
	on public.qorpera_company_network_rules (environment_id, commit_id)
	where commit_id is not null;
create index if not exists qorpera_folder_company_index_commit
	on public.qorpera_folder_company_index (environment_id, commit_id)
	where commit_id is not null;

create or replace function public.qorpera_folder_key(p_path text)
returns text
language plpgsql
immutable parallel safe strict
set search_path = ''
as $$
begin
	if octet_length(p_path) = char_length(p_path) then
		return lower(p_path collate "C");
	end if;
	return normalize(lower(upper(normalize(p_path, NFKC) collate "pg_c_utf8")), NFKC);
end $$;

create or replace function public.qorpera_company_path_key(p_path text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_path is null then return null; end if;
	if octet_length(p_path) = char_length(p_path) then
		return lower(p_path collate "C");
	end if;
	return normalize(lower(upper(normalize(p_path, NFKC))), NFKC);
end $$;

create or replace function public.qorpera_company_path_valid(p_path text, p_root boolean default false)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare v_candidate text; v_part text; v_code boolean; v_key text; v_parts text[];
begin
	if p_root and p_path = '' then return true; end if;
	if p_path is null or octet_length(p_path) not between 1 and 4096 then return false; end if;
	if octet_length(p_path) = char_length(p_path) then
		v_code := lower(split_part(p_path, '/', 1) collate "C") = 'code';
		if p_path ~ '[[:cntrl:]]' or strpos(p_path, chr(92)) > 0 or (strpos(p_path, '%') > 0 and not v_code) then
			return false;
		end if;
		foreach v_part in array string_to_array(p_path, '/') loop
			if v_part in ('', '.', '..') or v_part ~ '[. ]$'
				or (not v_code and (strpos(v_part, ':') > 0
					or v_part ~* '^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(\..*)?$')) then
				return false;
			end if;
		end loop;
		return true;
	end if;
	if p_path <> normalize(p_path, NFC) then return false; end if;
	v_key := public.qorpera_company_path_key(p_path);
	v_code := split_part(v_key, '/', 1) = 'code';
	v_parts := string_to_array(p_path, '/');
	foreach v_candidate in array array[p_path, v_key] loop
		if v_candidate ~ '[[:cntrl:]]' or strpos(v_candidate, chr(92)) > 0
			or (strpos(v_candidate, '%') > 0 and not v_code)
			or cardinality(string_to_array(v_candidate, '/')) <> cardinality(v_parts) then return false; end if;
		foreach v_part in array string_to_array(v_candidate, '/') loop
			if v_part in ('', '.', '..') or v_part ~ '[. ]$'
				or (not v_code and (strpos(v_part, ':') > 0
					or v_part ~* '^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(\..*)?$')) then
				return false;
			end if;
		end loop;
	end loop;
	return true;
end $$;

create or replace function public.qorpera_os_relative(p_path text)
returns text
language plpgsql
immutable parallel safe strict
set search_path = ''
as $$
declare v_head text;
begin
	if octet_length(p_path) = char_length(p_path) then
		if lower(left(p_path, 10) collate "C") = 'qorperaos/' then
			return substr(p_path, 11);
		elsif lower(p_path collate "C") = 'qorperaos' then
			return '';
		end if;
		return null;
	end if;
	v_head := split_part(p_path, '/', 1);
	if public.qorpera_folder_key(v_head) = 'qorperaos' then
		return substr(p_path, char_length(v_head) + 2);
	end if;
	return null;
end $$;

create or replace function public.qorpera_structured_path_kind(p_key text)
returns text
language plpgsql
immutable parallel safe
set search_path = ''
as $$
declare v_rel text := public.qorpera_os_relative(p_key);
begin
	if v_rel is null then return null; end if;
	return case
		when v_rel = 'vision/vision.md' then 'vision'
		when v_rel = 'vision/reading.md' then 'reading'
		when v_rel = 'agents/sections.md' then 'sections'
		when v_rel ~ '^connections/hook-[^/]*\.md$' then 'hook'
		when v_rel ~ '^connections/mailbox-[^/]*\.md$' then 'mailbox'
		when v_rel ~ '^connections/[^/]*\.md$' then 'connection'
		when v_rel = 'rules/network.toml' then 'network-rules'
		when v_rel ~ '^rules/[^/]*\.md$' then 'rule'
		when v_rel ~ '^human-tasks/[^/]*\.md$' then 'human-task'
		when v_rel ~ '^contacts/[^/]*\.md$' then 'contact'
		when v_rel = 'interfaces/order.md' then 'interface-order'
		when v_rel ~ '^interfaces/[^/]+/interface\.toml$' then 'interface'
		when v_rel ~ '^tables/[^/]+/table\.toml$' then 'table'
		when v_rel ~ '^tables/[^/]+/rows\.csv$' then 'table-rows'
		when v_rel ~ '^agents/groups/[^/]+/group\.md$' then 'group'
		when v_rel ~ '^agents/groups/[^/]+/memory/tree\.toml$' then 'memory-tree'
		when v_rel ~ '^agents/groups/[^/]+/memory/t([0-9]|1[0-4])/[0-9]{8}\.jsonl$' then 'memory-block'
		when v_rel ~ '^agents/groups/[^/]+/memory/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/run\.toml$'
			then 'memory-run'
		when v_rel ~ '^agents/groups/[^/]+/memory/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/log/[0-9]{8}\.jsonl$'
			then 'memory-steps'
		when v_rel ~ '^agents/groups/[^/]+/memory/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/t([0-9]|1[0-4])/[0-9]{8}\.jsonl$'
			then 'memory-run-block'
		when v_rel ~ '^agents/(groups|sections\.md)(/|$)' then null
		when v_rel ~ '^agents/[^/]+/agent\.md$' then 'agent'
		when v_rel ~ '^agents/[^/]+/memory/thread/tree\.toml$' then 'memory-tree'
		when v_rel ~ '^agents/[^/]+/memory/thread/t([0-9]|1[0-4])/[0-9]{8}\.jsonl$' then 'memory-block'
		when v_rel ~ '^agents/[^/]+/memory/thread/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/run\.toml$'
			then 'memory-run'
		when v_rel ~ '^agents/[^/]+/memory/thread/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/log/[0-9]{8}\.jsonl$'
			then 'memory-steps'
		when v_rel ~ '^agents/[^/]+/memory/thread/runs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/t([0-9]|1[0-4])/[0-9]{8}\.jsonl$'
			then 'memory-run-block'
		when v_rel ~ '^agents/[^/]+/routines/[^/]*\.md$' then 'routine'
		when v_rel ~ '^agents/[^/]+/todos/[^/]*\.md$' then 'todo'
		when v_rel ~ '^agents/[^/]+/todos/[^/]+/[^/]+/brief\.md$' then 'worker-brief'
		when v_rel ~ '^agents/[^/]+/todos/[^/]+/[^/]+/results\.md$' then 'worker-results'
	end;
end $$;

create or replace function public.qorpera_folder_ancestors(p_path text)
returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare v_parts text[]; v_n integer; v_i integer; v_acc text; v_out text[];
begin
	if p_path is null or strpos(p_path, '/') = 0 then return '{}'::text[]; end if;
	v_parts := string_to_array(p_path, '/');
	v_n := coalesce(cardinality(v_parts), 0);
	if v_n <= 1 then return '{}'::text[]; end if;
	v_acc := v_parts[1];
	v_out := array[v_acc];
	for v_i in 2 .. v_n - 1 loop
		v_acc := v_acc || '/' || v_parts[v_i];
		v_out := array_append(v_out, v_acc);
	end loop;
	return v_out;
end $$;

create or replace function public.qorpera_folder_under(p_key text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	return replace(replace(replace(p_key, '\', '\\'), '%', '\%'), '_', '\_') || '/%';
end $$;

create or replace function public.qorpera_folder_key_under(p_key text, p_prefix text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_prefix = '' then return true; end if;
	if p_key is null or p_prefix is null then return null; end if;
	return p_key = p_prefix or starts_with(p_key, p_prefix || '/');
end $$;

create or replace function public.qorpera_folder_parent_path(p_path text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_path is null or strpos(p_path, '/') = 0 then return null; end if;
	return regexp_replace(p_path, '/[^/]*$', '');
end $$;

create or replace function public.qorpera_folder_path_reserved(p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare v_head text;
begin
	if p_key is null then return null; end if;
	v_head := split_part(p_key, '/', 1);
	if v_head in ('.qorpera','trail','inbox','credentials','secrets') then return true; end if;
	if strpos(p_key, 'node_modules') = 0 and strpos(p_key, '.git') = 0 then return false; end if;
	return (v_head <> 'code'
			and exists (select 1 from unnest(string_to_array(p_key, '/')) as part where part = 'node_modules'))
		or exists (select 1 from unnest(string_to_array(p_key, '/')) with ordinality as p(part, n)
			where p.part in ('.git','repo.git') and (v_head <> 'code' or p.n <= 3));
end $$;

create or replace function public.qorpera_folder_upload_scope(p_actor jsonb)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
declare v_kind text := p_actor ->> 'kind'; v_id text;
begin
	if v_kind = 'platform' then return '00000000-0000-0000-0000-000000000000'::uuid; end if;
	if v_kind = 'run' then v_id := p_actor ->> 'runId';
	elsif v_kind = 'view' then v_id := p_actor ->> 'viewId';
	elsif v_kind = 'member' then v_id := p_actor ->> 'userId';
	else return null; end if;
	if coalesce(v_id, '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
		return v_id::uuid;
	end if;
	return null;
end $$;

create or replace function public.qorpera_folder_object_marked(p_profile_id uuid, p_sha256 text)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	return exists (select 1 from public.qorpera_folder_object_gc
		where profile_id = p_profile_id and sha256 = p_sha256 and lease_expires_at > clock_timestamp());
end $$;

create or replace function public.qorpera_folder_lock_clause(p_mode text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	return case p_mode
		when 'keyshare' then ' for key share'
		when 'share' then ' for share'
		when 'nokeyupdate' then ' for no key update'
		when 'update' then ' for update'
	end;
end $$;

create or replace function public.qorpera_folder_change_set_sha256(p_units jsonb)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	return encode(extensions.digest(convert_to(p_units::text, 'utf8'), 'sha256'), 'hex');
end $$;

create or replace function public.qorpera_folder_entry_json(
	p_path text, p_kind text, p_version uuid, p_seq bigint, p_manifest text,
	p_file text, p_bytes bigint, p_media text, p_executable boolean, p_updated_at timestamptz
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
	return jsonb_strip_nulls(jsonb_build_object(
		'path', p_path, 'kind', p_kind, 'version', p_version, 'seq', p_seq,
		'manifestSha256', p_manifest, 'fileSha256', p_file, 'bytes', p_bytes,
		'mediaType', p_media, 'executable', p_executable, 'updatedAt', p_updated_at
	));
end $$;

create or replace function public.qorpera_folder_hint_topic(p_environment_id uuid)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
	return 'qorpera-folder-' || p_environment_id::text;
end $$;

create or replace function public.qorpera_folder_spelled_contents(p_root_path text, p_contents jsonb)
returns table(ord bigint, path text, kind text, file jsonb)
language plpgsql
stable
set search_path = ''
as $$
begin
	if p_contents is null or p_contents = '[]'::jsonb then return; end if;
	return query
	with c as materialized (
		select t.ord, t.value ->> 'kind' as kind, string_to_array(t.value ->> 'path', '/') as parts,
			public.qorpera_folder_key(t.value ->> 'path') as key,
			case when t.value ->> 'kind' = 'file' then t.value -> 'file' end as file
		from jsonb_array_elements(p_contents) with ordinality as t(value, ord)
	), spelled as (
		select c.ord, p_root_path || '/' || string_agg(a.parts[cardinality(a.parts)], '/' order by x.i) as path
		from c cross join lateral generate_series(1, cardinality(c.parts)) as x(i)
		join c as a on a.key = public.qorpera_folder_key(array_to_string(c.parts[1:x.i], '/'))
		group by c.ord
	)
	select c.ord, s.path, c.kind, c.file from spelled s join c on c.ord = s.ord;
end $$;

create or replace function public.qorpera_folder_unit_objects(p_environment_id uuid, p_profile_id uuid, p_units jsonb)
returns setof text
language plpgsql
stable security definer
set search_path = ''
as $$
declare
	v_unit jsonb; v_op text;
	v_has_write boolean := false; v_has_new_folder boolean := false; v_has_copy boolean := false;
begin
	if p_units is null or p_units = '[]'::jsonb then return; end if;
	for v_unit in select value from jsonb_array_elements(p_units) loop
		v_op := v_unit ->> 'op';
		if v_op = 'write' then v_has_write := true;
		elsif v_op = 'new_folder' then v_has_new_folder := true;
		elsif v_op = 'copy' then v_has_copy := true; end if;
	end loop;
	if not v_has_write and not v_has_new_folder and not v_has_copy then return; end if;
	if not v_has_copy and not v_has_new_folder then
		return query
		with manifests as materialized (
			select distinct u -> 'file' ->> 'manifestSha256' as manifest
			from jsonb_array_elements(p_units) u
			where u ->> 'op' = 'write' and u -> 'file' ->> 'manifestSha256' is not null
		)
		select m.manifest from manifests m
		union
		select o ->> 'sha256'
		from manifests m
		join public.qorpera_verified_company_file_objects v
			on v.profile_id = p_profile_id and v.manifest_sha256 = m.manifest
		cross join jsonb_array_elements(v.objects) o;
		return;
	end if;
	if not v_has_copy then
		return query
		with manifests as materialized (
			select m.manifest from (
				select u -> 'file' ->> 'manifestSha256' as manifest from jsonb_array_elements(p_units) u where u ->> 'op' = 'write'
				union
				select c -> 'file' ->> 'manifestSha256'
				from jsonb_array_elements(p_units) u
				cross join jsonb_array_elements(case when u ->> 'op' = 'new_folder' and jsonb_typeof(u -> 'contents') = 'array'
					then u -> 'contents' else '[]'::jsonb end) c
				where c ->> 'kind' = 'file'
			) m where m.manifest is not null
		)
		select m.manifest from manifests m
		union
		select o ->> 'sha256'
		from manifests m
		join public.qorpera_verified_company_file_objects v
			on v.profile_id = p_profile_id and v.manifest_sha256 = m.manifest
		cross join jsonb_array_elements(v.objects) o;
		return;
	end if;
	return query
	with copies as materialized (
		select public.qorpera_folder_key(u ->> 'from') as k from jsonb_array_elements(p_units) u
		where u ->> 'op' in ('copy','move')
	), sources as (
		select c.k from copies c
		where (select count(*) from (select 1 from public.qorpera_folder_entries e
			where e.environment_id = p_environment_id and e.key_text > c.k || '/' and e.key_text < c.k || '0' limit 50001) s) <= 50000
	), manifests as materialized (
		select m.manifest from (
			select u -> 'file' ->> 'manifestSha256' as manifest from jsonb_array_elements(p_units) u where u ->> 'op' = 'write'
			union
			select c -> 'file' ->> 'manifestSha256' from jsonb_array_elements(p_units) u
			cross join jsonb_array_elements(case when u ->> 'op' = 'new_folder' and jsonb_typeof(u -> 'contents') = 'array'
				then u -> 'contents' else '[]'::jsonb end) c
			where c ->> 'kind' = 'file'
			union
			select e.manifest_sha256 from sources s join public.qorpera_folder_entries e
				on e.environment_id = p_environment_id and e.kind = 'file' and e.key_text = s.k
			union
			select e.manifest_sha256 from sources s join public.qorpera_folder_entries e
				on e.environment_id = p_environment_id and e.kind = 'file' and e.key_text > s.k || '/' and e.key_text < s.k || '0'
		) m where m.manifest is not null
	)
	select m.manifest from manifests m
	union
	select o ->> 'sha256' from manifests m
	join public.qorpera_verified_company_file_objects v on v.profile_id = p_profile_id and v.manifest_sha256 = m.manifest
	cross join jsonb_array_elements(v.objects) o;
end $$;

create or replace function public.qorpera_uuid_array_is_unique(p_values uuid[])
returns boolean
language plpgsql
immutable strict
set search_path = ''
as $$
begin
	if cardinality(p_values) <= 1 then return true; end if;
	return cardinality(p_values) = (
		select count(distinct item.value)
		from unnest(p_values) as item(value)
	);
end $$;

create or replace function public.qorpera_run_resumes_from_receipts(p_run_id uuid)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	-- WHY: 20260930547000 activation guard asserts this marker in prosrc
	return exists (select 1 from public.qorpera_execution_runs as run
		where run.id = p_run_id and run.memory_mode is distinct from 'tree'
			and not exists (select 1 from public.qorpera_memory_run_logs as log
				where log.environment_id = run.environment_id and log.run_id = run.id)
			and not exists (select 1 from public.qorpera_wake_occurrences as wake
				where wake.run_id = run.id and wake.source_kind = 'worker-dispatch' and wake.payload ->> 'species' = 'coding')
			and not exists (select 1 from public.qorpera_agent_sends as delivery
				where delivery.run_id = run.id and delivery.phase = 'final'));
end $$;

create or replace function public.qorpera_company_account_sponsor(p_profile_id uuid, p_staff_agent_id uuid)
returns table(binding_id uuid, version bigint)
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	return query
	select binding.id, sponsor.version
	from public.qorpera_execution_sponsor_bindings as binding
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = binding.id
		and sponsor.version = (select max(latest.version) from public.qorpera_execution_sponsor_versions as latest
			where latest.binding_id = binding.id)
	join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
	join public.qorpera_provider_connection_versions as version on version.connection_id = connection.id
		and version.version = sponsor.provider_connection_version
	join public.qorpera_profile_staff as staff on staff.profile_id = p_profile_id
		and staff.staff_agent_id = p_staff_agent_id and staff.employment_status = 'active'
	left join public.qorpera_staff_execution_authorities as authority on authority.profile_id = p_profile_id
		and authority.staff_agent_id = p_staff_agent_id and authority.sponsor_binding_id = binding.id
	where binding.profile_id = p_profile_id and binding.status = 'active'
		and sponsor.sponsor_kind <> 'member_connection' and sponsor.allow_autonomous
		and connection.profile_id = p_profile_id and connection.owner_user_id is null and connection.status = 'active'
		and connection.provider = coalesce(staff.model_provider, 'openai')
		and version.authorization_state = 'active' and version.allow_autonomous
		and version.native_harness <> 'claude-code'
		and not exists (select 1 from public.qorpera_provider_connection_versions as newer
			where newer.connection_id = connection.id and newer.version > version.version)
		and public.qorpera_provider_execution_enabled(connection.provider, version.authentication_mode, version.native_harness)
	order by (authority.staff_agent_id is not null) desc, sponsor.created_at desc, binding.id
	limit 1;
end $$;

create or replace function public.qorpera_starter_sponsor(
	p_profile_id uuid, p_requester uuid, p_staff_agent_id uuid, p_prefer_binding_id uuid
)
returns table(binding_id uuid, version bigint)
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	return query
	with own as (
		select binding.id as binding_id, sponsor.version, connection.id as connection_id,
			public.qorpera_native_account_remaining(connection.id, version.version) as remaining, sponsor.created_at,
			version.version as connection_version
		from public.qorpera_execution_sponsor_bindings as binding
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.binding_id = binding.id
			and sponsor.version = (select max(latest.version) from public.qorpera_execution_sponsor_versions as latest
				where latest.binding_id = binding.id)
		join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
		join public.qorpera_provider_connection_versions as version on version.connection_id = connection.id
			and version.version = sponsor.provider_connection_version
		join public.qorpera_profile_staff as staff on staff.profile_id = p_profile_id
			and staff.staff_agent_id = p_staff_agent_id and staff.employment_status = 'active'
		where binding.profile_id = p_profile_id and binding.status = 'active'
			and sponsor.sponsor_kind = 'member_connection' and sponsor.allow_autonomous
			and connection.profile_id = p_profile_id and connection.status = 'active'
			and connection.owner_user_id = p_requester
			and connection.provider = coalesce(staff.model_provider, 'openai')
			and version.authorization_state = 'active' and version.allow_autonomous
			and version.native_harness <> 'claude-code'
			and not exists (select 1 from public.qorpera_provider_connection_versions as newer
				where newer.connection_id = connection.id and newer.version > version.version)
			and public.qorpera_provider_execution_enabled(connection.provider, version.authentication_mode, version.native_harness)
			and exists (select 1 from public.qorpera_profile_members as member
				where member.profile_id = p_profile_id and member.user_id = p_requester)
	),
	followed as (
		select connection.id as connection_id, connection.owner_user_id is null as company
		from public.qorpera_provider_connections as connection
		where connection.id = public.qorpera_sponsor_binding_connection(p_prefer_binding_id)
			and (connection.owner_user_id is null or connection.owner_user_id = p_requester)
	),
	followed_company as (
		select binding.id as binding_id, sponsor.version, sponsor.created_at
		from followed
		join public.qorpera_provider_connections as connection on connection.id = followed.connection_id
		join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = connection.id
		join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		join public.qorpera_provider_connection_versions as version on version.connection_id = connection.id
			and version.version = sponsor.provider_connection_version
		join public.qorpera_profile_staff as staff on staff.profile_id = p_profile_id
			and staff.staff_agent_id = p_staff_agent_id and staff.employment_status = 'active'
		where followed.company and binding.profile_id = p_profile_id and binding.status = 'active'
			and sponsor.version = (select max(latest.version) from public.qorpera_execution_sponsor_versions as latest
				where latest.binding_id = binding.id)
			and sponsor.sponsor_kind <> 'member_connection' and sponsor.allow_autonomous
			and connection.profile_id = p_profile_id and connection.owner_user_id is null and connection.status = 'active'
			and connection.provider = coalesce(staff.model_provider, 'openai')
			and version.authorization_state = 'active' and version.allow_autonomous
			and version.native_harness <> 'claude-code'
			and not exists (select 1 from public.qorpera_provider_connection_versions as newer
				where newer.connection_id = connection.id and newer.version > version.version)
			and public.qorpera_provider_execution_enabled(connection.provider, version.authentication_mode, version.native_harness)
	)
	select candidate.binding_id, candidate.version from (
		select own.binding_id, own.version, 1 as rank, own.binding_id = p_prefer_binding_id as preferred, own.created_at
		from own join followed on not followed.company and followed.connection_id = own.connection_id
		union all
		select company.binding_id, company.version, 1, company.binding_id = p_prefer_binding_id, company.created_at
		from followed_company as company
		union all
		select ranked.binding_id, ranked.version, 2, false, ranked.created_at from (
			select own.binding_id, own.version, own.created_at
			from own where not exists (select 1 from followed)
			order by public.qorpera_native_account_rank(own.connection_id, own.connection_version), own.created_at desc,
				own.binding_id
			limit 1) as ranked
		union all
		select company.binding_id, company.version, 3, false, null::timestamptz
		from public.qorpera_company_account_sponsor(p_profile_id, p_staff_agent_id) as company
		where not exists (select 1 from followed) and not exists (select 1 from own)
	) as candidate
	order by candidate.rank, candidate.preferred desc, candidate.created_at desc nulls last, candidate.binding_id
	limit 1;
end $$;

create or replace function public.qorpera_folder_paths_resources(p_environment_id uuid, p_paths text[])
returns table(path text, resource public.qorpera_company_path_resources)
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	return query
	with resources as materialized (
		select r as res, public.qorpera_folder_key(r.path) as key
		from public.qorpera_company_path_resources r where r.environment_id = p_environment_id),
	shared as materialized (select resources.key from resources group by resources.key having count(*) > 1),
	paths as materialized (
		select distinct given.path, public.qorpera_folder_key(given.path) as key from unnest(p_paths) as given(path)),
	candidates as (
		select paths.path, paths.key, '' as candidate from paths where paths.key is not null
		union all
		select paths.path, paths.key, array_to_string(parts.part[1:depth.n], '/')
		from paths
		cross join lateral (select string_to_array(paths.key, '/') as part) parts
		cross join lateral generate_series(1, cardinality(parts.part)) as depth(n)
		where paths.key <> ''),
	covering as (
		select distinct on (candidates.path) candidates.path, resources.res, resources.key as resource_key
		from candidates join resources on resources.key = candidates.candidate
		where resources.key = candidates.key or (resources.res).path_match = 'subtree'
		order by candidates.path, length(resources.key) desc, (resources.res).id)
	select paths.path,
		case
			when split_part(paths.key, '/', 1) in ('credentials', 'secrets') then null
			when exists (select 1 from shared where shared.key = covering.resource_key) then null
			when split_part(paths.key, '/', 1) = 'members' and split_part(paths.key, '/', 3) = 'private'
				and ((covering.res).scope is distinct from 'member_private'
					or (covering.res).owner_user_id::text is distinct from split_part(paths.key, '/', 2)) then null
			else covering.res
		end
	from paths left join covering on covering.path = paths.path;
end $$;

create or replace function public.qorpera_company_state_entries(p_unit jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_unit is null or not (p_unit ? 'structured') or jsonb_typeof(p_unit -> 'structured') <> 'array' then
		return '{}'::jsonb;
	end if;
	return coalesce((select jsonb_object_agg(k.key, k.value)
		from (select distinct on (public.qorpera_folder_key(e.value ->> 'path'))
				public.qorpera_folder_key(e.value ->> 'path') as key, e.value
			from jsonb_array_elements(p_unit -> 'structured') with ordinality as e(value, ord)
			where jsonb_typeof(e.value) = 'object' and jsonb_typeof(e.value -> 'path') = 'string'
			order by public.qorpera_folder_key(e.value ->> 'path'), e.ord) k), '{}'::jsonb);
end $$;

create or replace function public.qorpera_company_state_unit_files(p_unit jsonb, p_eff_path text)
returns table(path text, key text, file jsonb)
language plpgsql
stable
set search_path = ''
as $$
declare v_op text := p_unit ->> 'op';
begin
	if v_op = 'write' then
		path := p_eff_path;
		key := public.qorpera_folder_key(p_eff_path);
		file := p_unit -> 'file';
		return next;
		return;
	end if;
	if v_op = 'new_folder' then
		return query
		select c.path, public.qorpera_folder_key(c.path), c.file
		from public.qorpera_folder_spelled_contents(p_eff_path, p_unit -> 'contents') c
		where c.kind = 'file';
	end if;
end $$;

create or replace function public.qorpera_company_state_seeded(p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_key is null then return null; end if;
	if p_key <> 'qorperaos' and not starts_with(p_key, 'qorperaos/') then return false; end if;
	return p_key = any (array[
		'qorperaos','qorperaos/vision','qorperaos/vision/vision.md','qorperaos/agents',
		'qorperaos/agents/sections.md','qorperaos/agents/groups','qorperaos/connections','qorperaos/human-tasks',
		'qorperaos/contacts','qorperaos/skills','qorperaos/rules',
		'qorperaos/interfaces','qorperaos/interfaces/order.md','qorperaos/tables','qorperaos/tables/areas',
		'qorperaos/tables/areas/table.toml','qorperaos/tables/areas/rows.csv'
	]);
end $$;

create or replace function public.qorpera_folder_memory_request()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare v_raw text := current_setting('qorpera.folder_memory', true);
begin
	if v_raw is null or v_raw = '' then return null; end if;
	return v_raw::jsonb;
end $$;

create or replace function public.qorpera_folder_worker_request()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare v_raw text := current_setting('qorpera.folder_worker', true);
begin
	if v_raw is null or v_raw = '' then return null; end if;
	return v_raw::jsonb;
end $$;

create or replace function public.qorpera_listener_source(p_source_kind text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	return p_source_kind in ('company-file', 'event', 'human-task', 'code-change', 'app-unhealthy', 'data-change');
end $$;

create or replace function public.qorpera_memory_message_erase_context(p_environment_id uuid, p_operation_key text)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare v_raw text := current_setting('qorpera.memory_message_erase', true); v_val jsonb;
begin
	if v_raw is null or v_raw = '' then return null; end if;
	v_val := v_raw::jsonb;
	if v_val ->> 'environmentId' = p_environment_id::text
		and v_val ->> 'operationKey' = p_operation_key
		and public.qorpera_folder_memory_request() ->> 'operationKey' = p_operation_key then
		return v_val;
	end if;
	return null;
end $$;

create or replace function public.qorpera_memory_message_erase_targets(p_environment_id uuid, p_operation_key text)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare v_ctx jsonb;
begin
	if coalesce(current_setting('qorpera.memory_message_erase', true), '') = '' then
		return '[]'::jsonb;
	end if;
	v_ctx := public.qorpera_memory_message_erase_context(p_environment_id, p_operation_key);
	if v_ctx is null then return '[]'::jsonb; end if;
	return public.qorpera_memory_message_erase_lock_targets(v_ctx);
end $$;

create or replace function public.qorpera_folder_code_host_outside(p_actor jsonb, p_path text)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_key text;
begin
	if coalesce(p_actor -> 'view' ->> 'kind' = 'code_host', false) is not true then return false; end if;
	v_key := public.qorpera_folder_key(p_path);
	return not coalesce(v_key = 'code' or starts_with(v_key, 'code/'), false);
end $$;

create or replace function public.qorpera_folder_coding_protected(p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	if p_key is null then return null; end if;
	if not starts_with(p_key, 'qorperaos/') then return false; end if;
	return p_key in ('qorperaos/agents','qorperaos/rules','qorperaos/interfaces')
		or starts_with(p_key, 'qorperaos/agents/')
		or starts_with(p_key, 'qorperaos/rules/')
		or starts_with(p_key, 'qorperaos/interfaces/')
		or p_key ~ '^qorperaos/tables/[^/]+/table\.toml$';
end $$;

create or replace function public.qorpera_sponsor_version_follows(p_binding_id uuid, p_pinned bigint, p_candidate bigint)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	if p_candidate = p_pinned then return true; end if;
	return coalesce((
		select p_candidate > p_pinned and later.sponsor_kind = pinned.sponsor_kind
			and later_connection.profile_id = pinned_connection.profile_id
			and later_connection.provider = pinned_connection.provider
			and later_connection.owner_user_id is not distinct from pinned_connection.owner_user_id
		from public.qorpera_execution_sponsor_versions as pinned
		join public.qorpera_provider_connections as pinned_connection on pinned_connection.id = pinned.provider_connection_id
		join public.qorpera_execution_sponsor_versions as later on later.binding_id = pinned.binding_id and later.version = p_candidate
		join public.qorpera_provider_connections as later_connection on later_connection.id = later.provider_connection_id
		where pinned.binding_id = p_binding_id and pinned.version = p_pinned), false);
end $$;

create or replace function public.qorpera_folder_actor_subtree_allowed(
	p_environment_id uuid, p_profile_id uuid, p_actor jsonb, p_from_key text, p_to_path text, p_permission text
)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_to_key text := public.qorpera_folder_key(p_to_path);
begin
	return public.qorpera_folder_actor_keys_allowed(
		p_environment_id, p_profile_id, p_actor, p_to_path,
		array(select v_to_key || substr(e.key_text, char_length(p_from_key) + 1)
			from public.qorpera_folder_entries e
			where e.environment_id = p_environment_id and e.kind <> 'claim'
				and e.key_text >= (p_from_key || '/') collate "C"
				and e.key_text < (p_from_key || '0') collate "C"),
		p_permission
	);
end $$;

alter function public.qorpera_company_path_principal_allowed(
	uuid, public.qorpera_company_path_resources, text, uuid, text
) stable;

create or replace function public.qorpera_run_allows_reasoning_effort(
	p_manifest jsonb, p_run public.qorpera_execution_runs
)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
	if public.qorpera_manifest_allows_reasoning_effort(p_manifest, p_run.reasoning_effort) then
		return true;
	end if;
	return coalesce(
		p_run.source_kind in ('session_turn','room_delivery')
		and public.qorpera_model_policy_thread_efforts(p_manifest -> 'modelPolicy') ? p_run.reasoning_effort,
		false
	);
end $$;

create or replace function public.qorpera_run_autonomous_authority(p_run public.qorpera_execution_runs)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_sponsor public.qorpera_execution_sponsor_versions%rowtype;
begin
	if p_run.source_kind in ('session_turn','room_delivery') then return true; end if;
	if p_run.source_kind = 'wake' then
		if exists (
			select 1 from public.qorpera_wake_occurrences w
			join public.qorpera_runtime_workers rw on rw.id = w.source_id and rw.profile_id = w.profile_id
			join public.qorpera_surface_sessions s on s.id = rw.surface_session_id and s.profile_id = w.profile_id
			where w.id = p_run.source_id and (w.run_id is null or w.run_id = p_run.id) and w.wake_kind = 'agent'
				and w.source_kind = 'worker-dispatch' and w.parent_run_id is null and w.profile_id = p_run.profile_id
				and rw.species = 'coding'
				and public.qorpera_surface_coding_member_initiated(s, p_run.requested_by_user_id)
		) then return true; end if;
		if exists (
			select 1 from public.qorpera_wake_occurrences w
			join public.qorpera_surface_sessions s on s.id = w.source_id and s.profile_id = w.profile_id
			where w.id = p_run.source_id and (w.run_id is null or w.run_id = p_run.id) and w.wake_kind = 'agent'
				and w.source_kind = 'surface-session' and w.profile_id = p_run.profile_id
				and coalesce((w.payload ->> 'memberInitiated')::boolean, false)
				and w.requested_by_user_id is not null
				and w.requested_by_user_id = p_run.requested_by_user_id
		) then return true; end if;
		if exists (
			select 1 from public.qorpera_wake_occurrences w
			join public.qorpera_surface_escalations e on e.id = w.source_id and e.profile_id = w.profile_id
			where w.id = p_run.source_id and (w.run_id is null or w.run_id = p_run.id) and w.wake_kind = 'agent'
				and w.source_kind = 'surface-escalation' and w.profile_id = p_run.profile_id
				and coalesce((w.payload ->> 'memberInitiated')::boolean, false)
				and w.requested_by_user_id is not null
				and w.requested_by_user_id = p_run.requested_by_user_id
		) then return true; end if;
		if exists (
			select 1 from public.qorpera_wake_occurrences w
			where w.id = p_run.source_id and (w.run_id is null or w.run_id = p_run.id) and w.wake_kind = 'agent'
				and w.source_kind = 'light-ask' and w.profile_id = p_run.profile_id
				and w.requested_by_user_id = p_run.requested_by_user_id
		) then return true; end if;
	end if;
	select * into v_sponsor from public.qorpera_execution_sponsor_versions
	where binding_id = p_run.sponsor_binding_id and version = p_run.sponsor_version;
	return coalesce(v_sponsor.allow_autonomous and public.qorpera_provider_autonomous_authority(
		v_sponsor.provider_connection_id, v_sponsor.provider_connection_version), false);
end $$;

create or replace function public.qorpera_execution_sponsor_available(p_run public.qorpera_execution_runs)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
	if not public.qorpera_run_autonomous_authority(p_run) then
		return false;
	end if;
	return exists (
		select 1
		from public.qorpera_execution_sponsor_bindings as binding
		join public.qorpera_execution_sponsor_versions as sponsor
			on sponsor.binding_id = binding.id and sponsor.version = p_run.sponsor_version
		join public.qorpera_provider_connections as connection
			on connection.id = sponsor.provider_connection_id
		join public.qorpera_execution_sponsor_reservations as reservation
			on reservation.run_id = p_run.id and reservation.status = 'reserved'
		join public.qorpera_runner_model_policies as policy on policy.job_id = p_run.job_id
		where binding.id = p_run.sponsor_binding_id and binding.profile_id = p_run.profile_id
			and binding.status = 'active' and connection.profile_id = p_run.profile_id
			and connection.status = 'active'
			and (
				sponsor.sponsor_kind <> 'member_connection'
				or exists (
					select 1 from public.qorpera_profile_members as member
					where member.profile_id = p_run.profile_id
						and member.user_id = connection.owner_user_id
				)
			)
	);
end $$;

create or replace function public.qorpera_folder_native_lease_current(
	p_lease_id uuid, p_run_id uuid, p_job_id uuid, p_runner_id uuid, p_assignment_id uuid,
	p_credential_capsule_id uuid, p_compute_identity_id uuid, p_provider text, p_native_harness text
)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_job public.qorpera_runner_jobs%rowtype;
	v_lease public.qorpera_native_provider_connection_leases%rowtype;
begin
	if auth.role() <> 'service_role' and session_user <> 'qorpera_secret_broker' then
		raise exception 'native provider host authority is required' using errcode = '42501';
	end if;
	select run.* into v_run
	from public.qorpera_execution_runs as run
	where run.id = p_run_id and run.job_id = p_job_id;
	select job.* into v_job
	from public.qorpera_runner_jobs as job
	where job.id = p_job_id and job.run_id = p_run_id;
	select lease.* into v_lease
	from public.qorpera_native_provider_connection_leases as lease
	where lease.id = p_lease_id
		and lease.run_id = p_run_id and lease.job_id = p_job_id
		and lease.runner_id = p_runner_id and lease.assignment_id = p_assignment_id
		and lease.credential_capsule_id = p_credential_capsule_id
		and lease.compute_identity_id = p_compute_identity_id;
	if v_run.id is null or v_job.id is null or v_lease.id is null
		or v_job.status <> 'leased' or v_job.runner_id <> p_runner_id
		or v_job.client_lease_id <> p_assignment_id
		or v_job.lease_expires_at <= statement_timestamp()
		or v_lease.status <> 'active' or v_lease.expires_at <= statement_timestamp()
		or v_run.compute_identity_id is distinct from p_compute_identity_id
		or not public.qorpera_execution_sponsor_available(v_run)
		or not public.qorpera_execution_compute_available(v_run) then
		raise exception 'native provider execution authority is unavailable' using errcode = '42501';
	end if;
	if not exists (
		select 1
		from public.qorpera_runner_assignments as assignment
		join public.qorpera_execution_sponsor_versions as sponsor
			on sponsor.binding_id = v_run.sponsor_binding_id
			and sponsor.version = v_run.sponsor_version
		join public.qorpera_provider_connections as connection
			on connection.id = sponsor.provider_connection_id
		join public.qorpera_provider_connection_versions as version
			on version.connection_id = sponsor.provider_connection_id
			and version.version = sponsor.provider_connection_version
		join public.qorpera_native_credential_capsules as capsule
			on capsule.id = version.credential_capsule_id
		join public.qorpera_member_compute_identities as identity
			on identity.id = v_run.compute_identity_id
		join public.qorpera_provider_execution_policies as policy
			on policy.provider = connection.provider
			and policy.authentication_mode = 'native_subscription'
			and policy.native_harness = version.native_harness
		where assignment.id = p_assignment_id
			and assignment.run_id = p_run_id and assignment.job_id = p_job_id
			and assignment.runner_id = p_runner_id
			and assignment.status = 'accepted'
			and assignment.expires_at > statement_timestamp()
			and sponsor.provider_connection_id = v_lease.provider_connection_id
			and sponsor.provider_connection_version = v_lease.provider_connection_version
			and connection.provider = p_provider and connection.status = 'active'
			and version.authentication_mode = 'native_subscription'
			and version.native_harness = p_native_harness
			and version.authorization_state = 'active'
			and capsule.id = p_credential_capsule_id and capsule.status = 'active'
			and capsule.compute_identity_id = p_compute_identity_id
			and identity.status = 'active'
			and policy.implementation_status = 'supported'
			and policy.enablement_status = 'enabled'
	) then
		raise exception 'native provider execution authority is unavailable' using errcode = '42501';
	end if;
	return jsonb_build_object(
		'lease_id', v_lease.id,
		'run_id', v_lease.run_id,
		'job_id', v_lease.job_id,
		'runner_id', v_lease.runner_id,
		'assignment_id', v_lease.assignment_id,
		'credential_capsule_id', v_lease.credential_capsule_id,
		'compute_identity_id', v_lease.compute_identity_id,
		'status', v_lease.status,
		'expires_at', v_lease.expires_at
	);
end $$;

create or replace function public.qorpera_folder_native_run_current(p_binding jsonb)
returns public.qorpera_execution_runs
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_lease_id uuid := (p_binding ->> 'leaseId')::uuid;
	v_run_id uuid := (p_binding ->> 'runId')::uuid;
	v_job_id uuid := (p_binding ->> 'jobId')::uuid;
	v_runner_id uuid := (p_binding ->> 'runnerId')::uuid;
	v_assignment_id uuid := (p_binding ->> 'assignmentId')::uuid;
	v_capsule_id uuid := (p_binding ->> 'credentialCapsuleId')::uuid;
	v_identity_id uuid := (p_binding ->> 'computeIdentityId')::uuid;
	v_provider text := p_binding ->> 'provider';
	v_harness text := p_binding ->> 'nativeHarness';
	v_run public.qorpera_execution_runs%rowtype;
	v_job public.qorpera_runner_jobs%rowtype;
	v_lease public.qorpera_native_provider_connection_leases%rowtype;
	v_identity public.qorpera_member_compute_identities%rowtype;
	v_runner public.qorpera_runners%rowtype;
	v_assignment_expires_at timestamptz;
begin
	if auth.role() is distinct from 'service_role' and session_user <> 'qorpera_secret_broker' then
		raise exception 'native host authority is required' using errcode = '42501';
	end if;
	select * into v_run from public.qorpera_execution_runs where id = v_run_id;
	select * into v_job from public.qorpera_runner_jobs where id = v_job_id;
	select * into v_lease from public.qorpera_native_provider_connection_leases where id = v_lease_id;
	select * into v_identity from public.qorpera_member_compute_identities where id = v_identity_id;
	if v_job.id is null or v_run.id is null or v_lease.id is null or v_identity.id is null
		or v_run.job_id is distinct from v_job.id or v_job.run_id is distinct from v_run.id
		or v_job.runner_id is distinct from v_runner_id or v_job.client_lease_id is distinct from v_assignment_id
		or v_lease.job_id is distinct from v_job.id or v_lease.run_id is distinct from v_run.id
		or v_lease.runner_id is distinct from v_runner_id or v_lease.assignment_id is distinct from v_assignment_id
		or v_lease.credential_capsule_id is distinct from v_capsule_id
		or v_lease.compute_identity_id is distinct from v_identity_id
		or v_run.compute_identity_id is distinct from v_identity.id
		or v_identity.profile_id is distinct from v_run.profile_id then
		raise exception 'native execution binding is unavailable' using errcode = '42501';
	end if;
	if public.qorpera_company_execution_paused(v_identity.profile_id) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	select * into v_runner from public.qorpera_runners where id = v_runner_id;
	if v_identity.status <> 'active' or v_identity.recovery_pending_id is not null
		or v_run.compute_recovery_epoch is distinct from v_identity.recovery_epoch
		or v_runner.id is null or v_runner.compute_identity_id is distinct from v_identity.id
		or v_runner.compute_recovery_epoch is distinct from v_identity.recovery_epoch then
		raise exception 'native execution generation is fenced for recovery' using errcode = '42501';
	end if;
	if v_job.status <> 'leased' or v_job.lease_expires_at <= statement_timestamp()
		or v_lease.status <> 'active' or v_lease.expires_at <= statement_timestamp()
		or not public.qorpera_execution_sponsor_available(v_run)
		or not public.qorpera_execution_compute_available(v_run) then
		raise exception 'native provider execution authority is unavailable' using errcode = '42501';
	end if;
	select assignment.expires_at into v_assignment_expires_at
	from public.qorpera_runner_assignments as assignment
	join public.qorpera_execution_sponsor_versions as sponsor
		on sponsor.binding_id = v_run.sponsor_binding_id and sponsor.version = v_run.sponsor_version
	join public.qorpera_provider_connections as connection
		on connection.id = sponsor.provider_connection_id
	join public.qorpera_provider_connection_versions as version
		on version.connection_id = sponsor.provider_connection_id and version.version = sponsor.provider_connection_version
	join public.qorpera_native_credential_capsules as capsule
		on capsule.id = version.credential_capsule_id
	join public.qorpera_provider_execution_policies as policy
		on policy.provider = connection.provider
		and policy.authentication_mode = 'native_subscription'
		and policy.native_harness = version.native_harness
	where assignment.id = v_assignment_id
		and assignment.run_id = v_run_id and assignment.job_id = v_job_id
		and assignment.runner_id = v_runner_id
		and assignment.status = 'accepted'
		and assignment.expires_at > statement_timestamp()
		and sponsor.provider_connection_id = v_lease.provider_connection_id
		and sponsor.provider_connection_version = v_lease.provider_connection_version
		and connection.provider = v_provider and connection.status = 'active'
		and version.authentication_mode = 'native_subscription'
		and version.native_harness = v_harness
		and version.authorization_state = 'active'
		and capsule.id = v_capsule_id and capsule.status = 'active'
		and capsule.compute_identity_id = v_identity_id
		and policy.implementation_status = 'supported'
		and policy.enablement_status = 'enabled';
	if not found then
		raise exception 'native provider execution authority is unavailable' using errcode = '42501';
	end if;
	if v_runner.session_token_sha256 is null
		or v_runner.session_token_sha256 !~ '^[0-9a-f]{64}$'
		or (v_job.lease_token_sha256 is not null and v_job.lease_token_sha256 !~ '^[0-9a-f]{64}$')
		or v_runner.status <> 'active'
		or not (
			v_runner.session_expires_at > statement_timestamp()
			or (v_runner.previous_session_token_sha256 = v_runner.session_token_sha256
				and v_runner.previous_session_expires_at > statement_timestamp())
		) then
		raise exception 'runner broker authorization is invalid' using errcode = '42501';
	end if;
	if v_job.lease_token_sha256 is null then
		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC01', 'message', 'runner job lease is unavailable', 'details', null, 'hint', null)::text, detail = '{"status":409,"headers":{}}';
	end if;
	if v_run.deadline_at <= statement_timestamp() then
		raise exception 'runner execution sponsor is unavailable' using errcode = '42501';
	end if;
	if v_run.model_provider is distinct from v_provider
		or v_run.model_id is distinct from p_binding ->> 'model'
		or v_run.job_type <> 'agent_turn' or v_run.required_capability <> 'agent_turn'
		or v_run.deadline_at <= clock_timestamp() or v_job.lease_expires_at <= clock_timestamp()
		or v_lease.expires_at <= clock_timestamp()
		or v_assignment_expires_at <= clock_timestamp()
		or v_runner.session_expires_at <= clock_timestamp() then
		raise exception 'native tool run is unavailable' using errcode = '42501';
	end if;
	return v_run;
end $$;

create or replace function public.qorpera_fence_native_context(
	p_environment_id uuid, p_binding jsonb, p_paths text[], p_view jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '25s'
set lock_timeout = '3s'
as $$
declare
	v_tool jsonb;
	v_resolved jsonb;
	v_run public.qorpera_execution_runs%rowtype;
	v_view public.qorpera_native_context_views%rowtype;
	v_parent uuid;
	v_ordinal integer;
	v_output jsonb;
	v_output_sha text;
	v_captures jsonb := '[]'::jsonb;
	v_receipt jsonb;
	v_manifest jsonb;
	v_lease public.qorpera_native_provider_connection_leases%rowtype;
	v_until timestamptz;
	v_remaining bigint;
	v_authority jsonb;
	v_kept jsonb;
begin
	if auth.role() is distinct from 'service_role' or p_binding is null then
		raise exception 'Context fence requires cloud authority' using errcode = '42501';
	end if;
	if not public.qorpera_environment_is_folder_v2(p_environment_id) then
		raise exception 'The context fence serves folder-v2 companies only' using errcode = '0A000';
	end if;
	v_tool := public.qorpera_folder_tool_run(p_binding, '[]'::jsonb);
	v_run := jsonb_populate_record(null::public.qorpera_execution_runs, v_tool -> 'run');
	if v_run.environment_id is distinct from p_environment_id then
		raise exception 'Company File authority is unavailable' using errcode = '42501';
	end if;
	v_resolved := v_tool -> 'resolved';
	perform public.qorpera_folder_run_reads_current(p_environment_id, v_run.profile_id, v_resolved);
	if not exists (select 1 from public.qorpera_native_execution_launches where run_id = v_run.id) then
		raise exception 'Native launch provenance is unavailable' using errcode = '42501';
	end if;
	if jsonb_typeof(p_view) is distinct from 'object' or pg_column_size(p_view) > 16777216
		or p_view - array['schema','requestId','threadId','turnId','purpose','outputs'] <> '{}'::jsonb
		or p_view ->> 'schema' is distinct from 'qorpera.native-context-view/v1'
		or coalesce(p_view ->> 'requestId','') !~ '^[A-Za-z0-9_:.-]{1,160}$'
		or coalesce(p_view ->> 'threadId','') !~ '^[A-Za-z0-9_:.-]{1,160}$'
		or (p_view -> 'turnId' is distinct from 'null'::jsonb and coalesce(p_view ->> 'turnId','') !~ '^[A-Za-z0-9_:.-]{1,160}$')
		or coalesce(p_view ->> 'purpose','') not in ('prewarm','turn','compaction')
		or jsonb_typeof(p_view -> 'outputs') is distinct from 'array' then
		raise exception 'Context view is invalid' using errcode = '22023';
	end if;
	if p_view ->> 'purpose' = 'prewarm' and p_view -> 'outputs' <> '[]'::jsonb then
		raise exception 'Context view budget is invalid' using errcode = '22023';
	end if;
	if p_view -> 'outputs' <> '[]'::jsonb then
		for v_output in select value from jsonb_array_elements(p_view -> 'outputs') loop
			if jsonb_typeof(v_output) is distinct from 'object'
				or v_output - array['callId','kind','sha256','bytes','readId','readSha256','includedBytes','includedSha256','capture'] <> '{}'::jsonb
				or coalesce(v_output ->> 'callId','') !~ '^[A-Za-z0-9_:.-]{1,160}$'
				or coalesce(v_output ->> 'kind','') not in ('function_call_output','custom_tool_call_output')
				or coalesce(v_output ->> 'sha256','') !~ '^[0-9a-f]{64}$'
				or coalesce(v_output ->> 'bytes','') !~ '^[1-9][0-9]{0,4}$'
				or (v_output ->> 'bytes')::integer > 32768 then
				raise exception 'Context output is invalid' using errcode = '22023';
			end if;
			if v_output ? 'capture' then
				if jsonb_typeof(v_output -> 'capture') is distinct from 'object' or coalesce(v_output #>> '{capture,assetId}', '')
						!~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
					raise exception 'Native capture invalid' using errcode = '22023';
				end if;
				v_captures := v_captures || jsonb_build_array(v_output -> 'capture');
			end if;
			if v_output -> 'readId' is distinct from 'null'::jsonb then
				select r.output_sha256 into v_output_sha from public.qorpera_folder_run_releases rel
				join public.qorpera_folder_run_read_records r on r.run_id = rel.run_id and r.release_id = rel.release_id
				where rel.run_id = v_run.id and rel.environment_id = p_environment_id
					and rel.release_id = case when coalesce(v_output ->> 'readId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
						then (v_output ->> 'readId')::uuid end
				limit 1;
				if v_output_sha is null or v_output_sha is distinct from v_output ->> 'readSha256'
					or coalesce(v_output ->> 'includedBytes','') !~ '^(0|[1-9][0-9]{0,4})$'
					or (v_output ->> 'includedBytes')::integer > 32768
					or coalesce(v_output ->> 'includedSha256','') !~ '^[0-9a-f]{64}$' then
					raise exception 'Context read provenance differs' using errcode = '42501';
				end if;
			elsif v_output -> 'readSha256' is distinct from 'null'::jsonb
				or v_output -> 'includedBytes' is distinct from 'null'::jsonb
				or v_output -> 'includedSha256' is distinct from 'null'::jsonb then
				raise exception 'Unexpected context read provenance' using errcode = '22023';
			end if;
		end loop;
		if (select count(distinct output ->> 'callId') from jsonb_array_elements(p_view -> 'outputs') output)
			<> jsonb_array_length(p_view -> 'outputs') then
			raise exception 'Duplicate context output' using errcode = '22023';
		end if;
		if jsonb_array_length(v_captures) > 0 then
			perform public.qorpera_folder_office_captures_checked(
				p_binding, public.qorpera_describe_native_tool_authority(p_binding), v_captures
			);
		end if;
	end if;
	select * into v_view from public.qorpera_native_context_views where run_id = v_run.id and request_id = p_view ->> 'requestId';
	if found then
		if v_view.view <> p_view then raise exception 'Context request replay differs' using errcode = '23505'; end if;
	else
		select id, ordinal into v_parent, v_ordinal from public.qorpera_native_context_views
		where run_id = v_run.id order by ordinal desc limit 1;
		insert into public.qorpera_native_context_views(run_id, ordinal, parent_id, request_id, view)
		values (v_run.id, coalesce(v_ordinal, 0) + 1, v_parent, p_view ->> 'requestId', p_view)
		returning * into v_view;
	end if;
	v_receipt := jsonb_build_object(
		'schema', 'qorpera.native-context-view-receipt/v1',
		'viewId', v_view.id, 'requestId', v_view.request_id, 'sha256', v_view.sha256, 'ordinal', v_view.ordinal
	);
	v_run := public.qorpera_folder_native_run_current(p_binding);
	v_manifest := public.qorpera_execution_runtime_manifest_head(v_run);
	if not public.qorpera_run_allows_reasoning_effort(v_manifest, v_run)
		or (v_run.service_tier is null) <> (v_manifest #>> '{modelPolicy,fastMode}' is null)
		or v_run.reasoning_policy_sha256 is distinct from
			encode(extensions.digest(convert_to((v_manifest -> 'modelPolicy')::text, 'utf8'), 'sha256'), 'hex') then
		raise exception 'Run reasoning policy is unavailable' using errcode = '42501';
	end if;
	select * into strict v_lease from public.qorpera_native_provider_connection_leases
	where id = (p_binding ->> 'leaseId')::uuid;
	select least(v_lease.expires_at, job.lease_expires_at, assignment.expires_at, runner.session_expires_at, v_run.deadline_at)
	into strict v_until from public.qorpera_runner_jobs job
	join public.qorpera_runner_assignments assignment on assignment.id = (p_binding ->> 'assignmentId')::uuid
	join public.qorpera_runners runner on runner.id = v_lease.runner_id where job.id = v_run.job_id;
	v_remaining := least(30000, floor(extract(epoch from (v_until - clock_timestamp())) * 1000)::bigint);
	if v_remaining is null or v_remaining <= 0 then
		raise exception 'native tool authority expired' using errcode = '42501';
	end if;
	v_authority := jsonb_build_object('schema', 'qorpera.native-tool-authority/v1', 'validForMs', v_remaining,
		'identity', jsonb_build_object(
			'companyId', v_run.profile_id, 'environmentId', v_run.environment_id, 'runId', v_run.id, 'jobId', v_run.job_id,
			'runnerId', v_lease.runner_id, 'assignmentId', v_lease.assignment_id, 'leaseId', v_lease.id,
			'computeIdentityId', v_run.compute_identity_id, 'staffAgentId', v_run.staff_agent_id,
			'staffVersion', v_run.staff_version, 'sessionId', v_run.session_id,
			'requesterUserId', v_run.requested_by_user_id, 'sponsorUserId', v_run.sponsored_by_user_id,
			'sponsorBindingId', v_run.sponsor_binding_id, 'sponsorVersion', v_run.sponsor_version,
			'providerConnectionId', v_lease.provider_connection_id,
			'providerConnectionVersion', v_lease.provider_connection_version,
			'audienceKind', v_run.audience_kind, 'audienceUserId', v_run.audience_user_id,
			'runtimeBundleId', v_run.runtime_bundle_id, 'runtimeBundleSha256', v_run.runtime_bundle_sha256,
			'reasoningEffort', v_run.reasoning_effort, 'reasoningPolicySha256', v_run.reasoning_policy_sha256,
			'provider', v_run.model_provider, 'nativeHarness', 'codex-cli', 'model', v_run.model_id));
	if p_paths is null then
		raise exception 'Company File context read set is invalid' using errcode = '22023';
	end if;
	perform public.qorpera_folder_run_reads_current(p_environment_id, v_run.profile_id, v_resolved);
	if coalesce(cardinality(p_paths), 0) = 0 then
		v_kept := '[]'::jsonb;
	else
		select coalesce(jsonb_agg(sent.path order by sent.ordinal), '[]'::jsonb) into v_kept
		from unnest(p_paths) with ordinality as sent(path, ordinal)
		where exists (select 1 from public.qorpera_company_run_read_paths kept
			where kept.run_id = v_run.id
				and kept.path_key_sha256 = extensions.digest(public.qorpera_company_path_key(sent.path), 'sha256')
				and kept.path = sent.path collate "C");
	end if;
	return jsonb_build_object('schema', 'qorpera.native-context-fence/v1', 'authority', v_authority,
		'receipt', v_receipt, 'kept', v_kept);
end $$;

create or replace function public.qorpera_folder_read_actor(p_environment_id uuid, p_actor jsonb)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_kind text := p_actor ->> 'kind'; v_profile uuid;
begin
	if v_kind in ('platform', 'member') then
		if exists (select 1 from public.qorpera_company_files f
			join public.qorpera_company_deletions d on d.profile_id = f.profile_id
			where f.environment_id = p_environment_id and f.core = 'folder-v2') then
			raise exception 'Company is being deleted' using errcode = '55000';
		end if;
		if v_kind = 'platform' and p_actor - array['kind'] = '{}'::jsonb then return null; end if;
		if v_kind = 'member' and p_actor - array['kind','userId'] = '{}'::jsonb
			and coalesce(p_actor ->> 'userId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
			return p_actor;
		end if;
	end if;
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id and core = 'folder-v2';
	if v_kind = 'view' then
		if v_profile is null then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
		return public.qorpera_folder_view_resolve(p_environment_id, v_profile, p_actor) - 'lockTargets' - 'attribution';
	end if;
	if v_kind is distinct from 'run' or p_actor - array['kind','runId','jobId','runnerId','assignmentId'] <> '{}'::jsonb
		or coalesce(p_actor ->> 'runId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'jobId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'runnerId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'assignmentId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
		raise exception 'Folder actor is invalid' using errcode = '22023';
	end if;
	if v_profile is null then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
	if public.qorpera_company_execution_paused(v_profile) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	return public.qorpera_folder_run_resolve(p_environment_id, v_profile, p_actor) - 'lockTargets' - 'attribution';
end $$;

create or replace function public.qorpera_folder_upload_actor(p_environment_id uuid, p_actor jsonb, p_stop boolean)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_profile uuid; v_scope uuid := public.qorpera_folder_upload_scope(p_actor); v_auth jsonb;
begin
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id and core = 'folder-v2';
	if v_profile is null then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
	if p_stop and public.qorpera_company_execution_paused(v_profile) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	if exists (select 1 from public.qorpera_company_deletions where profile_id = v_profile) then
		raise exception 'Company is being deleted' using errcode = '55000';
	end if;
	if v_scope is null then raise exception 'Folder actor is invalid' using errcode = '22023'; end if;
	v_auth := public.qorpera_folder_read_actor(p_environment_id, p_actor);
	if p_actor ->> 'kind' = 'member' then
		if not exists (select 1 from public.qorpera_profile_members
			where profile_id = v_profile and user_id = v_scope) then
			raise exception 'Company membership is required' using errcode = '42501';
		end if;
	end if;
	return jsonb_build_object('profileId', v_profile, 'kind', p_actor ->> 'kind', 'scopeId', v_scope, 'auth', v_auth);
end $$;

create or replace function public.qorpera_folder_seal_upload(p_environment_id uuid, p_actor jsonb, p_intent uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
	v_actor jsonb;
	v_intent public.qorpera_folder_upload_intents%rowtype;
	v_missing jsonb;
	v_locked bigint;
	v_total bigint;
	v_marked boolean;
	v_verified_existed boolean;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Folder core authority is required' using errcode = '42501';
	end if;
	v_actor := public.qorpera_folder_upload_actor(p_environment_id, p_actor, true);
	select * into v_intent from public.qorpera_folder_upload_intents where id = p_intent and environment_id = p_environment_id;
	if not found or v_intent.actor_kind is distinct from v_actor ->> 'kind'
		or v_intent.scope_id is distinct from (v_actor ->> 'scopeId')::uuid or v_intent.expires_at <= clock_timestamp() then
		raise exception 'Upload intent is unavailable' using errcode = '42501';
	end if;
	perform 1 from public.qorpera_profile_objects o
	join public.qorpera_folder_upload_intent_objects i on i.intent_id = v_intent.id and i.sha256 = o.sha256 and i.bytes = o.bytes
		and (i.held or i.put)
	where o.profile_id = v_intent.profile_id order by o.sha256 collate "C" for key share of o;
	get diagnostics v_locked = row_count;
	select count(*), coalesce(bool_or(g.sha256 is not null), false)
	into v_total, v_marked
	from public.qorpera_folder_upload_intent_objects i
	left join public.qorpera_folder_object_gc g
		on g.profile_id = v_intent.profile_id and g.sha256 = i.sha256 and g.lease_expires_at > clock_timestamp()
	where i.intent_id = v_intent.id;
	if v_marked then
		perform public.qorpera_folder_object_collecting();
	end if;
	if v_locked < v_total then
		select coalesce(jsonb_agg(i.sha256 order by i.sha256 collate "C"), '[]'::jsonb) into v_missing
		from public.qorpera_folder_upload_intent_objects i
		where i.intent_id = v_intent.id and (not (i.held or i.put) or not exists (select 1 from public.qorpera_profile_objects o
			where o.profile_id = v_intent.profile_id and o.sha256 = i.sha256 and o.bytes = i.bytes));
		if jsonb_array_length(v_missing) > 0 then
			return jsonb_build_object('schema', 'qorpera.folder-seal/v1', 'state', 'incomplete', 'intentId', v_intent.id,
				'missing', v_missing);
		end if;
	end if;
	v_verified_existed := exists (
		select 1 from public.qorpera_verified_company_file_objects
		where profile_id = v_intent.profile_id and manifest_sha256 = v_intent.manifest_sha256 and verifier_version = 2
	);
	if not v_verified_existed then
		insert into public.qorpera_verified_company_file_objects(profile_id, manifest_sha256, verifier_version, manifest_bytes,
			file_sha256, bytes, media_type, executable, objects)
		values (v_intent.profile_id, v_intent.manifest_sha256, 2, octet_length(convert_to(v_intent.manifest_text, 'utf8')),
			v_intent.file_sha256, v_intent.bytes, v_intent.media_type, v_intent.executable,
			(select jsonb_agg(jsonb_build_object('sha256', i.sha256, 'bytes', i.bytes) order by i.sha256 collate "C")
				from public.qorpera_folder_upload_intent_objects i where i.intent_id = v_intent.id))
		on conflict (profile_id, manifest_sha256, verifier_version) do nothing;
	end if;
	if v_intent.bytes > 0 and (
		not v_verified_existed
		or not exists (
			select 1 from public.qorpera_folder_file_chunks
			where profile_id = v_intent.profile_id and manifest_sha256 = v_intent.manifest_sha256
		)
	) then
		insert into public.qorpera_folder_file_chunks(profile_id, chunk_sha256, manifest_sha256)
		select distinct v_intent.profile_id, c ->> 'sha256', v_intent.manifest_sha256
		from jsonb_array_elements(v_intent.manifest_text::jsonb -> 'chunks') c
		on conflict do nothing;
	end if;
	if v_intent.state = 'open' then
		update public.qorpera_folder_upload_intents
		set state = 'sealed', sealed_at = clock_timestamp(), expires_at = clock_timestamp() + interval '1 hour'
		where id = v_intent.id;
	end if;
	return jsonb_build_object('schema', 'qorpera.folder-seal/v1', 'state', 'sealed', 'intentId', v_intent.id,
		'file', jsonb_build_object('manifestSha256', v_intent.manifest_sha256, 'fileSha256', v_intent.file_sha256,
			'bytes', v_intent.bytes, 'mediaType', v_intent.media_type, 'executable', v_intent.executable));
end $$;

create or replace function public.qorpera_folder_storage_usage_changed(
	p_op text, p_old public.qorpera_profile_objects, p_new public.qorpera_profile_objects
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_profile uuid := case when p_op = 'DELETE' then p_old.profile_id else p_new.profile_id end;
	v_sha256 text := case when p_op = 'DELETE' then p_old.sha256 else p_new.sha256 end;
	v_bytes bigint;
	v_objects bigint;
	v_bucket smallint;
begin
	if not public.qorpera_company_is_folder_v2(v_profile)
		or (p_op = 'UPDATE' and p_old.profile_id is distinct from p_new.profile_id) then
		return false;
	end if;
	v_bytes := case p_op when 'INSERT' then p_new.bytes when 'DELETE' then -p_old.bytes else p_new.bytes - p_old.bytes end;
	v_objects := case p_op when 'INSERT' then 1 when 'DELETE' then -1 else 0 end;
	if v_bytes <> 0 or v_objects <> 0 then
		v_bucket := case when v_sha256 ~ '^[0-9a-f]{2}'
			then (get_byte(decode(left(v_sha256, 2), 'hex'), 0) & 15)::smallint
			else (abs(hashtext(coalesce(v_sha256, ''))) % 16)::smallint end;
		update public.qorpera_folder_storage_usage
		set bytes = bytes + v_bytes,
			objects = objects + v_objects,
			updated_at = clock_timestamp()
		where profile_id = v_profile and bucket = v_bucket;
		if not found then
			if not exists (select 1 from public.qorpera_folder_storage_usage where profile_id = v_profile) then
				insert into public.qorpera_folder_storage_usage(profile_id, bucket, bytes, objects)
				select v_profile, 0::smallint, coalesce(sum(o.bytes), 0) - v_bytes, count(*) - v_objects
				from public.qorpera_profile_objects o where o.profile_id = v_profile
				on conflict (profile_id, bucket) do nothing;
			end if;
			insert into public.qorpera_folder_storage_usage(profile_id, bucket, bytes, objects, updated_at)
			values (v_profile, v_bucket, v_bytes, v_objects, clock_timestamp())
			on conflict (profile_id, bucket) do update
			set bytes = public.qorpera_folder_storage_usage.bytes + excluded.bytes,
				objects = public.qorpera_folder_storage_usage.objects + excluded.objects,
				updated_at = excluded.updated_at;
		end if;
	end if;
	return true;
end $$;

create or replace function public.qorpera_folder_actor_rules(
	p_environment_id uuid, p_profile_id uuid, p_actor jsonb, p_permission text
)
returns table(
	rkey text, rkey_prefix text, rkey_len integer, resource_id uuid, path_match text,
	scope text, owner_user_id uuid, is_shared boolean, allowed boolean, receipt jsonb
)
language plpgsql
stable security definer
set search_path = ''
as $$
begin
	return query
	with keyed as (
		select r, public.qorpera_folder_key(r.path) collate "C" as rkey
		from public.qorpera_company_path_resources r
		where r.environment_id = p_environment_id
	),
	resources as materialized (
		select k.r, k.rkey, count(*) over (partition by k.rkey) > 1 as is_shared
		from keyed k
	)
	select res.rkey,
		(res.rkey || '/') collate "C" as rkey_prefix,
		length(res.rkey)::integer as rkey_len,
		(res.r).id as resource_id,
		(res.r).path_match,
		(res.r).scope,
		(res.r).owner_user_id,
		res.is_shared,
		case when res.is_shared then false
			else coalesce(public.qorpera_folder_actor_resource_allowed(p_profile_id, p_actor, res.r, p_permission), false)
		end as allowed,
		case when p_permission = 'read' and not res.is_shared and p_actor ->> 'kind' = 'staff_agent' then
			jsonb_build_object(
				'resourceId', (res.r).id,
				'resourceRevision', (res.r).authority_revision,
				'grantId', (g.grant_row).id,
				'grantRevision', (g.grant_row).revision
			)
		end as receipt
	from resources res
	left join lateral (
		select public.qorpera_folder_agent_grant(res.r, (p_actor ->> 'staffAgentId')::uuid, 'read') as grant_row
		where p_permission = 'read' and not res.is_shared and p_actor ->> 'kind' = 'staff_agent'
	) g on true;
end $$;

create or replace function public.qorpera_folder_object_readable_state(
	p_environment_id uuid, p_profile_id uuid, p_auth jsonb, p_sha256 text
)
returns text
language plpgsql
stable security definer
set search_path = ''
as $$
declare
	v_code_host boolean := coalesce(p_auth -> 'view' ->> 'kind' = 'code_host', false);
	v_state text;
begin
	with keyed as (
		select r, public.qorpera_folder_key(r.path) collate "C" as rkey
		from public.qorpera_company_path_resources r
		where r.environment_id = p_environment_id
	),
	resources as (
		select k.r, k.rkey, count(*) over (partition by k.rkey) > 1 as is_shared
		from keyed k
	),
	rules as materialized (
		select res.rkey,
			(res.rkey || '/') collate "C" as rkey_prefix,
			length(res.rkey)::integer as rkey_len,
			(res.r).id as resource_id,
			(res.r).path_match,
			(res.r).scope,
			(res.r).owner_user_id,
			res.is_shared,
			case when res.is_shared then false
				else coalesce(public.qorpera_folder_actor_resource_allowed(p_profile_id, p_auth, res.r, 'read'), false)
			end as allowed
		from resources res
	),
	has_allowed as materialized (
		select exists (select 1 from rules r where r.allowed and not r.is_shared) as ok
	),
	manifests as materialized (
		select p_sha256 as manifest
		union
		select c.manifest_sha256
		from public.qorpera_folder_file_chunks c
		where c.profile_id = p_profile_id and c.chunk_sha256 = p_sha256
	)
	select case
		when not (select ok from has_allowed) then 'none'
		else coalesce(
			(
				select case
					when cov.scope in ('company_shared', 'company_rules', 'member_private')
						and not (e.key_text >= 'code/' collate "C" and e.key_text < 'code0' collate "C" and position('/repo.git/objects/' in e.key_text) > 0)
					then 'active_fenceable'
					else 'active'
				end
				from manifests m
				join public.qorpera_folder_entries e
					on e.environment_id = p_environment_id and e.kind = 'file' and e.manifest_sha256 = m.manifest
				cross join lateral (
					select r.scope, r.owner_user_id, r.is_shared, r.allowed
					from rules r
					where r.rkey = e.key_text
						or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(e.key_text, r.rkey_prefix)))
					order by r.rkey_len desc, r.resource_id
					limit 1
				) cov
				where (not v_code_host or e.key_text = 'code' or (e.key_text >= 'code/' collate "C" and e.key_text < 'code0' collate "C"))
					and split_part(e.key_text, '/', 1) not in ('credentials', 'secrets')
					and cov.allowed and not cov.is_shared
					and not (
						split_part(e.key_text, '/', 1) = 'members'
						and split_part(e.key_text, '/', 3) = 'private'
						and (cov.scope is distinct from 'member_private'
							or cov.owner_user_id::text is distinct from split_part(e.key_text, '/', 2))
					)
				limit 1
			),
			case
				when exists (
					select 1
					from manifests m
					join public.qorpera_folder_path_versions v
						on v.environment_id = p_environment_id and v.manifest_sha256 is not null and v.manifest_sha256 = m.manifest
					cross join lateral (select public.qorpera_folder_key(v.path) collate "C" as k) vk
					cross join lateral (
						select r.scope, r.owner_user_id, r.is_shared, r.allowed
						from rules r
						where r.rkey = vk.k
							or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(vk.k, r.rkey_prefix)))
						order by r.rkey_len desc, r.resource_id
						limit 1
					) cov
					where (not v_code_host or vk.k = 'code' or (vk.k >= 'code/' collate "C" and vk.k < 'code0' collate "C"))
						and split_part(vk.k, '/', 1) not in ('credentials', 'secrets')
						and cov.allowed and not cov.is_shared
						and not (
							split_part(vk.k, '/', 1) = 'members'
							and split_part(vk.k, '/', 3) = 'private'
							and (cov.scope is distinct from 'member_private'
								or cov.owner_user_id::text is distinct from split_part(vk.k, '/', 2))
						)
				) then 'historical'
				when exists (
					select 1
					from manifests m
					join public.qorpera_folder_conflict_copies k
						on k.environment_id = p_environment_id and k.manifest_sha256 = m.manifest
					cross join lateral (
						select r.scope, r.owner_user_id, r.is_shared, r.allowed
						from rules r
						where r.rkey = k.key_text
							or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(k.key_text, r.rkey_prefix)))
						order by r.rkey_len desc, r.resource_id
						limit 1
					) cov
					where (not v_code_host or k.key_text = 'code' or (k.key_text >= 'code/' collate "C" and k.key_text < 'code0' collate "C"))
						and split_part(k.key_text, '/', 1) not in ('credentials', 'secrets')
						and cov.allowed and not cov.is_shared
						and not (
							split_part(k.key_text, '/', 1) = 'members'
							and split_part(k.key_text, '/', 3) = 'private'
							and (cov.scope is distinct from 'member_private'
								or cov.owner_user_id::text is distinct from split_part(k.key_text, '/', 2))
						)
				) then 'historical'
				when exists (
					select 1
					from manifests m
					join public.qorpera_company_files f
						on f.environment_id = p_environment_id and f.profile_id = p_profile_id and f.core = 'folder-v2'
					join public.qorpera_surface_change_files scf
						on scf.profile_id = p_profile_id and scf.manifest_sha256 = m.manifest
					cross join lateral (
						select r.scope, r.owner_user_id, r.is_shared, r.allowed
						from rules r
						where r.rkey = scf.key_text
							or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(scf.key_text, r.rkey_prefix)))
						order by r.rkey_len desc, r.resource_id
						limit 1
					) cov
					where (not v_code_host or scf.key_text = 'code' or (scf.key_text >= 'code/' collate "C" and scf.key_text < 'code0' collate "C"))
						and split_part(scf.key_text, '/', 1) not in ('credentials', 'secrets')
						and cov.allowed and not cov.is_shared
						and not (
							split_part(scf.key_text, '/', 1) = 'members'
							and split_part(scf.key_text, '/', 3) = 'private'
							and (cov.scope is distinct from 'member_private'
								or cov.owner_user_id::text is distinct from split_part(scf.key_text, '/', 2))
						)
				) then 'historical'
				else 'none'
			end
		)
	end
	into v_state;
	return coalesce(v_state, 'none');
end $$;

create or replace function public.qorpera_folder_actor_resource_allowed(
	p_profile_id uuid, p_actor jsonb, p_resource public.qorpera_company_path_resources, p_permission text
)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_requester uuid; v_staff uuid; v_worker_req jsonb;
begin
	if p_resource.id is null then return false; end if;
	if (p_actor -> 'view' ->> 'companyWide')::boolean
		and not ((p_resource.path = '' and p_resource.scope = 'company_shared')
			or (p_resource.scope = 'company_rules' and p_permission = 'read')) then
		return false;
	end if;
	if p_actor ->> 'kind' = 'platform' then return true; end if;
	if p_actor ->> 'kind' = 'member' then
		return public.qorpera_folder_principal_allowed(p_profile_id, p_resource, 'member', (p_actor ->> 'userId')::uuid, p_permission);
	end if;
	if p_actor ->> 'kind' is distinct from 'staff_agent' then return false; end if;
	if p_permission = 'write' and coalesce(current_setting('qorpera.folder_worker', true), '') <> '' then
		v_worker_req := public.qorpera_folder_worker_request();
		if v_worker_req ->> 'action' = 'report'
			and v_worker_req ->> 'runId' = p_actor ->> 'runId'
			and (public.qorpera_run_worker((p_actor ->> 'runId')::uuid)).folder_key
				= public.qorpera_folder_key(v_worker_req ->> 'folder') then
			return true;
		end if;
	end if;
	if p_permission = 'write' and p_actor ->> 'sessionKind' = 'in_house' and p_actor ->> 'workerAccess' = 'read' then
		return false;
	end if;
	v_requester := (p_actor ->> 'requesterUserId')::uuid;
	v_staff := (p_actor ->> 'staffAgentId')::uuid;
	if not public.qorpera_folder_principal_allowed(p_profile_id, p_resource, 'member', v_requester, p_permission) then
		return false;
	end if;
	if p_actor -> 'audience' ->> 'kind' = 'company' then
		return p_resource.scope <> 'member_private'
			and public.qorpera_folder_principal_allowed(p_profile_id, p_resource, 'staff_agent', v_staff, p_permission);
	elsif p_actor -> 'audience' ->> 'kind' = 'member_private' then
		return (p_actor -> 'audience' ->> 'userId')::uuid is not distinct from v_requester
			and (p_resource.scope <> 'member_private' or p_resource.owner_user_id = v_requester)
			and public.qorpera_folder_principal_allowed(p_profile_id, p_resource, 'staff_agent', v_staff, p_permission);
	end if;
	return false;
end $$;

create or replace function public.qorpera_wake_ancestry(p_parent_run uuid, p_actor_staff uuid, p_recipient uuid, p_root uuid)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_parent public.qorpera_wake_occurrences%rowtype; v_agents uuid[] := '{}'; v_root uuid := p_root;
begin
	if p_parent_run is null and p_actor_staff is null then
		if p_recipient is null then return null; end if;
		return jsonb_build_object('rootId', v_root, 'agentIds', jsonb_build_array(p_recipient));
	end if;
	if p_parent_run is not null then
		select w.* into v_parent from public.qorpera_wake_occurrences w
		join public.qorpera_execution_runs r on r.id = w.run_id and r.staff_agent_id = w.staff_agent_id
		where w.run_id = p_parent_run;
		if not found or v_parent.wake_schema <> 'qorpera.wake-envelope/v1'
			or public.qorpera_runtime_wake_policy_internal(p_parent_run) ->> 'kind' is distinct from v_parent.wake_kind
			or (p_actor_staff is not null and v_parent.staff_agent_id <> p_actor_staff)
			or v_parent.causal_root_id is null or cardinality(v_parent.causal_agent_ids) < 1 then return null; end if;
		v_agents := v_parent.causal_agent_ids; v_root := v_parent.causal_root_id;
	elsif p_actor_staff is not null then
		v_agents := array[p_actor_staff];
	end if;
	if p_recipient is null or p_recipient = v_agents[cardinality(v_agents)] then return null; end if;
	return jsonb_build_object('rootId', v_root, 'agentIds', to_jsonb(array_remove(v_agents, p_recipient) || p_recipient));
end $$;

create or replace function public.qorpera_runtime_wake_policy_internal(p_run_id uuid)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare v_wake public.qorpera_wake_occurrences%rowtype; v_run public.qorpera_execution_runs%rowtype;
	v_trigger jsonb; v_reporting text := 'optional'; v_count integer; v_human integer; v_kickoff integer; v_kind text;
begin
	select * into v_run from public.qorpera_execution_runs where id = p_run_id;
	if not found then return public.qorpera_wake_policy_value(null); end if;
	select * into v_wake from public.qorpera_wake_occurrences where run_id = p_run_id;
	if not found or v_wake.wake_schema <> 'qorpera.wake-envelope/v1'
		or v_wake.source_id is null or v_wake.causal_root_id is null
		or cardinality(v_wake.causal_agent_ids) < 1
		or v_wake.causal_agent_ids[cardinality(v_wake.causal_agent_ids)] is distinct from v_wake.staff_agent_id
		or v_wake.staff_agent_id is distinct from v_run.staff_agent_id
		or v_wake.staff_version is null or v_run.staff_version is null or v_run.staff_version < v_wake.staff_version
		or v_wake.requested_by_user_id is distinct from v_run.requested_by_user_id
		or v_wake.profile_id is distinct from v_run.profile_id
		or v_wake.environment_id is distinct from v_run.environment_id
		or v_wake.sponsor_binding_id is distinct from v_run.sponsor_binding_id
		or v_wake.sponsor_version is distinct from v_run.sponsor_version
		or v_wake.logical_computer_id is distinct from v_run.logical_computer_id
		or v_wake.session_id is distinct from v_run.session_id then
		return public.qorpera_wake_policy_value(null);
	end if;
	if not exists (select 1 from public.qorpera_profile_staff as staff where staff.profile_id = v_run.profile_id
		and staff.staff_agent_id = v_run.staff_agent_id and staff.version >= v_run.staff_version) then
		return public.qorpera_wake_policy_value(null);
	end if;
	if v_run.source_kind = 'session_turn' then
		if v_wake.source_kind <> 'input' or v_run.job_type <> 'agent_turn'
			or v_wake.wake_kind not in ('human','first-run')
			or not coalesce(v_wake.source_id = any(v_run.input_ids), false)
			or v_wake.payload -> 'inputIds' is distinct from to_jsonb(v_run.input_ids) then
			return public.qorpera_wake_policy_value(null);
		end if;
		select count(*), count(*) filter(where kind = 'user_message'), count(*) filter(where kind = 'kickoff')
		into v_count, v_human, v_kickoff from public.qorpera_session_inputs
		where id = any(v_run.input_ids) and session_id = v_run.session_id and author_user_id = v_run.requested_by_user_id
			and execution_run_id = v_run.id;
		v_kind := case when v_count = cardinality(v_run.input_ids) and v_count = v_human + v_kickoff
			then case when v_human > 0 then 'human' when v_kickoff = 1 then 'first-run' end end;
		if v_kind is null or v_kind <> v_wake.wake_kind
			or not public.qorpera_uuid_array_is_unique(v_run.input_ids) then
			return public.qorpera_wake_policy_value(null);
		end if;
		return public.qorpera_wake_policy_value(v_wake.wake_kind, v_reporting);
	elsif v_run.source_kind = 'room_delivery' then
		if v_wake.wake_kind <> 'room' or v_wake.source_kind <> 'room'
			or v_run.source_id is distinct from v_wake.id or cardinality(v_run.input_ids) <> 0
			or v_run.job_type <> 'agent_turn' then
			return public.qorpera_wake_policy_value(null);
		end if;
	elsif v_run.source_kind = 'wake' then
		if v_run.source_id is distinct from v_wake.id or cardinality(v_run.input_ids) <> 0
			or not ((v_wake.wake_kind = 'routine' and v_wake.source_kind in ('schedule','company-file','event','code-change','app-unhealthy','data-change'))
				or (v_wake.wake_kind = 'agent' and v_wake.source_kind in ('coworker','office-activation','worker-dispatch','worker-completion','machine-event',
					'human-task','machine-checkin','light-ask','surface-session','surface-escalation'))) then
			return public.qorpera_wake_policy_value(null);
		end if;
		if v_wake.source_kind = 'schedule' and v_wake.source_id is distinct from v_wake.routine_id then
			return public.qorpera_wake_policy_value(null);
		elsif v_wake.source_kind = 'company-file' then
			if (v_wake.file_event_id is not null and v_wake.source_id is distinct from v_wake.file_event_id)
				or (v_wake.file_event_id is null and not exists (select 1 from public.qorpera_folder_commits c
					where c.id = v_wake.source_id and c.environment_id = v_wake.environment_id and c.seq is not null)) then
				return public.qorpera_wake_policy_value(null);
			end if;
		elsif v_wake.source_kind = 'coworker' and v_wake.source_id is distinct from v_wake.id then
			return public.qorpera_wake_policy_value(null);
		elsif v_wake.source_kind in ('event','code-change','app-unhealthy','data-change') and v_wake.file_event_id is not null then
			return public.qorpera_wake_policy_value(null);
		elsif v_wake.source_kind = 'light-ask' then
			if v_wake.parent_run_id is not null or v_wake.session_id is not null
				or not exists (select 1 from public.qorpera_light_asks a where a.id = v_wake.source_id and a.wake_id = v_wake.id) then
				return public.qorpera_wake_policy_value(null);
			end if;
		elsif v_wake.source_kind = 'surface-session' then
			if v_wake.parent_run_id is not null or v_wake.session_id is not null
				or not exists (select 1 from public.qorpera_surface_sessions s where s.id = v_wake.source_id and s.wake_id = v_wake.id) then
				return public.qorpera_wake_policy_value(null);
			end if;
		elsif v_wake.source_kind = 'surface-escalation' then
			if v_wake.parent_run_id is not null
				or not exists (select 1 from public.qorpera_surface_escalations e where e.id = v_wake.source_id and e.profile_id = v_wake.profile_id) then
				return public.qorpera_wake_policy_value(null);
			end if;
		elsif v_wake.source_kind = 'human-task' then
			if v_wake.parent_run_id is not null or (public.qorpera_folder_human_task_wake_marker(v_wake)).id is null then
				return public.qorpera_wake_policy_value(null);
			end if;
		end if;
	else
		return public.qorpera_wake_policy_value(null);
	end if;
	if v_wake.wake_kind = 'routine' then
		select t.value into v_trigger from public.qorpera_cloud_routine_versions v,
			lateral jsonb_array_elements(v.triggers) t(value)
		where v.routine_id = v_wake.routine_id and v.version = v_wake.routine_version
			and v.profile_id = v_run.profile_id and v.environment_id = v_run.environment_id
			and v.created_by_user_id = v_run.requested_by_user_id and v.staff_agent_id = v_run.staff_agent_id
			and v.sponsor_binding_id = v_run.sponsor_binding_id
			and public.qorpera_sponsor_version_follows(v.sponsor_binding_id, v.sponsor_version,
				public.qorpera_wake_standing_sponsor_version(v_wake))
			and v.required_capability = v_run.required_capability and v.job_type = v_run.job_type
			and t.value ->> 'id' = v_wake.trigger_id;
		if v_trigger is null or not public.qorpera_cloud_routine_trigger_valid(v_trigger) then
			return public.qorpera_wake_policy_value(null); end if;
		if (v_wake.source_kind = 'schedule' and v_trigger ->> 'kind' not in ('schedule','once'))
			or (v_wake.source_kind = 'company-file' and v_trigger ->> 'kind' <> case when v_wake.file_event_id is null
				then 'file-change' else 'listener' end)
			or (v_wake.source_kind = 'event' and (v_trigger ->> 'kind' <> 'listener'
				or v_trigger ->> 'source' is distinct from 'event'
				or v_wake.source_id is distinct from (v_trigger ->> 'hookId')::uuid))
			or (v_wake.source_kind = 'code-change' and (v_trigger ->> 'kind' <> 'listener'
				or v_trigger ->> 'source' is distinct from 'code-change'))
			or (v_wake.source_kind = 'app-unhealthy' and (v_trigger ->> 'kind' <> 'listener'
				or v_trigger ->> 'source' is distinct from 'app-unhealthy'))
			or (v_wake.source_kind = 'data-change' and (v_trigger ->> 'kind' <> 'listener'
				or v_trigger ->> 'source' is distinct from 'data-change')) then
			return public.qorpera_wake_policy_value(null); end if;
		v_reporting := coalesce(v_trigger ->> 'replyPolicy', 'required');
	end if;
	if v_wake.wake_kind = 'room' then
		if exists (select 1 from public.qorpera_company_rooms room
			where room.session_id = v_wake.session_id and room.bound_staff_agent_id = v_wake.staff_agent_id) then
			v_reporting := 'required';
		elsif exists (select 1 from public.qorpera_room_mentions mention
			where mention.input_id = v_wake.source_id and mention.principal_kind = 'staff_agent'
				and mention.principal_id = v_wake.staff_agent_id) then
			v_reporting := 'required';
		end if;
	end if;
	if v_wake.source_kind in ('worker-completion','machine-event','machine-checkin') and v_wake.session_id is not null
		and public.qorpera_runtime_wake_policy_internal(v_wake.parent_run_id) ->> 'final' <> 'forbidden' then
		v_reporting := 'continuation'; end if;
	if v_wake.source_kind = 'coworker' and v_wake.session_id is not null then v_reporting := 'pair'; end if;
	if v_wake.source_kind in ('human-task','surface-escalation') and v_wake.session_id is not null then v_reporting := 'continuation'; end if;
	return public.qorpera_wake_policy_value(v_wake.wake_kind, v_reporting);
end $$;

create or replace function public.qorpera_folder_structured_lock(
	p_environment_id uuid, p_targets jsonb, p_from_rank smallint, p_to_rank smallint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_target record; v_count bigint; v_k1 uuid; v_k2 uuid; v_k3 uuid; v_pk text;
begin
	if p_targets is null or p_targets = '[]'::jsonb then return; end if;
	for v_target in
		select min((t ->> 'rank')::smallint) as rank, t ->> 'tbl' as tbl, lower(t ->> 'key') as key,
			max(array_position(array['keyshare','share','nokeyupdate','update'], t ->> 'mode')) as strength,
			bool_or(coalesce((t ->> 'required')::boolean, false)) as required
		from jsonb_array_elements(p_targets) t
		group by 2, 3
		having min((t ->> 'rank')::smallint) between p_from_rank and p_to_rank
		order by 1, array_position(array['qorpera_profiles','qorpera_profile_staff','qorpera_company_rooms',
			'qorpera_company_room_members','qorpera_cloud_routines','qorpera_runtime_agent_todos','qorpera_runtime_workers',
			'qorpera_folder_human_task_index','qorpera_folder_contact_index','qorpera_folder_table_index',
			'qorpera_event_hooks','qorpera_memory_run_logs'], t ->> 'tbl'),
			lower(t ->> 'key') collate "C"
	loop
		if v_target.strength is null or v_target.strength not between 1 and 4 then
			raise exception 'Folder lock mode is unknown' using errcode = 'XX000';
		end if;
		if v_target.tbl = 'qorpera_profiles' then
			if v_target.strength <> 1 then
				raise exception 'The company row is locked FOR KEY SHARE only' using errcode = 'XX000';
			end if;
			perform 1 from public.qorpera_profiles where id = v_target.key::uuid for key share;
		elsif v_target.tbl = 'qorpera_profile_staff' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_profile_staff where profile_id = v_k1 and staff_agent_id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_profile_staff where profile_id = v_k1 and staff_agent_id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_profile_staff where profile_id = v_k1 and staff_agent_id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_profile_staff where profile_id = v_k1 and staff_agent_id = v_k2 for update;
			end if;
		elsif v_target.tbl = 'qorpera_company_rooms' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_company_rooms where id = v_k1 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_company_rooms where id = v_k1 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_company_rooms where id = v_k1 for no key update;
			else
				perform 1 from public.qorpera_company_rooms where id = v_k1 for update;
			end if;
		elsif v_target.tbl = 'qorpera_company_room_members' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_pk := split_part(v_target.key, ':', 2);
			v_k3 := split_part(v_target.key, ':', 3)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_company_room_members where room_id = v_k1 and principal_kind = v_pk and principal_id = v_k3 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_company_room_members where room_id = v_k1 and principal_kind = v_pk and principal_id = v_k3 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_company_room_members where room_id = v_k1 and principal_kind = v_pk and principal_id = v_k3 for no key update;
			else
				perform 1 from public.qorpera_company_room_members where room_id = v_k1 and principal_kind = v_pk and principal_id = v_k3 for update;
			end if;
		elsif v_target.tbl = 'qorpera_cloud_routines' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_cloud_routines where id = v_k1 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_cloud_routines where id = v_k1 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_cloud_routines where id = v_k1 for no key update;
			else
				perform 1 from public.qorpera_cloud_routines where id = v_k1 for update;
			end if;
		elsif v_target.tbl = 'qorpera_runtime_agent_todos' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_runtime_agent_todos where id = v_k1 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_runtime_agent_todos where id = v_k1 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_runtime_agent_todos where id = v_k1 for no key update;
			else
				perform 1 from public.qorpera_runtime_agent_todos where id = v_k1 for update;
			end if;
		elsif v_target.tbl = 'qorpera_runtime_workers' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_runtime_workers where id = v_k1 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_runtime_workers where id = v_k1 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_runtime_workers where id = v_k1 for no key update;
			else
				perform 1 from public.qorpera_runtime_workers where id = v_k1 for update;
			end if;
		elsif v_target.tbl = 'qorpera_folder_human_task_index' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_folder_human_task_index where environment_id = v_k1 and id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_folder_human_task_index where environment_id = v_k1 and id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_folder_human_task_index where environment_id = v_k1 and id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_folder_human_task_index where environment_id = v_k1 and id = v_k2 for update;
			end if;
		elsif v_target.tbl = 'qorpera_folder_contact_index' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_folder_contact_index where environment_id = v_k1 and id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_folder_contact_index where environment_id = v_k1 and id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_folder_contact_index where environment_id = v_k1 and id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_folder_contact_index where environment_id = v_k1 and id = v_k2 for update;
			end if;
		elsif v_target.tbl = 'qorpera_folder_table_index' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_folder_table_index where environment_id = v_k1 and id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_folder_table_index where environment_id = v_k1 and id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_folder_table_index where environment_id = v_k1 and id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_folder_table_index where environment_id = v_k1 and id = v_k2 for update;
			end if;
		elsif v_target.tbl = 'qorpera_event_hooks' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_event_hooks where id = v_k1 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_event_hooks where id = v_k1 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_event_hooks where id = v_k1 for no key update;
			else
				perform 1 from public.qorpera_event_hooks where id = v_k1 for update;
			end if;
		elsif v_target.tbl = 'qorpera_memory_run_logs' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_memory_run_logs where environment_id = v_k1 and run_id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_memory_run_logs where environment_id = v_k1 and run_id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_memory_run_logs where environment_id = v_k1 and run_id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_memory_run_logs where environment_id = v_k1 and run_id = v_k2 for update;
			end if;
		else
			raise exception 'Folder lock target table % is unknown', v_target.tbl using errcode = 'XX000';
		end if;
		get diagnostics v_count = row_count;
		if v_count = 0 and v_target.required then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
	end loop;
end $$;

create or replace function public.qorpera_folder_lock_commit_rank(
	p_environment_id uuid, p_targets jsonb, p_rank smallint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_target record; v_count bigint; v_k1 uuid; v_k2 uuid;
begin
	if p_targets is null or p_targets = '[]'::jsonb then return; end if;
	if p_rank = 6 then
		for v_target in
			select g.tbl, g.key, g.strength, g.required
			from (select t ->> 'tbl' as tbl, lower(t ->> 'key') as key,
					max(array_position(array['keyshare','share','nokeyupdate','update'], t ->> 'mode')) as strength,
					bool_or(coalesce((t ->> 'required')::boolean, false)) as required
				from jsonb_array_elements(p_targets) t
				where (t ->> 'rank')::smallint = 6
				group by 1, 2) g
			left join lateral (select public.qorpera_folder_key(r.path) as folder_key from public.qorpera_company_path_resources r
				where r.id = case when g.tbl = 'qorpera_company_path_resources' then g.key::uuid end) res on true
			order by g.tbl, res.folder_key collate "C", g.key collate "C"
		loop
			if v_target.strength is null or v_target.strength not between 1 and 4 then
				raise exception 'Folder lock mode is unknown' using errcode = 'XX000';
			end if;
			if v_target.tbl <> 'qorpera_company_path_resources' then
				raise exception 'Folder lock target table % at rank % is unknown', v_target.tbl, p_rank using errcode = 'XX000';
			end if;
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_company_path_resources where id = v_k1 and environment_id = p_environment_id for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_company_path_resources where id = v_k1 and environment_id = p_environment_id for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_company_path_resources where id = v_k1 and environment_id = p_environment_id for no key update;
			else
				perform 1 from public.qorpera_company_path_resources where id = v_k1 and environment_id = p_environment_id for update;
			end if;
			get diagnostics v_count = row_count;
			if v_count = 0 and v_target.required then
				raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
			end if;
		end loop;
		return;
	end if;
	for v_target in
		select t ->> 'tbl' as tbl, lower(t ->> 'key') as key,
			max(array_position(array['keyshare','share','nokeyupdate','update'], t ->> 'mode')) as strength,
			bool_or(coalesce((t ->> 'required')::boolean, false)) as required
		from jsonb_array_elements(p_targets) t
		where (t ->> 'rank')::smallint = p_rank
		group by 1, 2
		order by 1, lower(t ->> 'key') collate "C"
	loop
		if v_target.strength is null or v_target.strength not between 1 and 4 then
			raise exception 'Folder lock mode is unknown' using errcode = 'XX000';
		end if;
		if p_rank = 1 and v_target.tbl = 'qorpera_profile_members' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_profile_members where profile_id = v_k1 and user_id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_profile_members where profile_id = v_k1 and user_id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_profile_members where profile_id = v_k1 and user_id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_profile_members where profile_id = v_k1 and user_id = v_k2 for update;
			end if;
		elsif p_rank = 3 and v_target.tbl = 'qorpera_staff_execution_authorities' then
			v_k1 := split_part(v_target.key, ':', 1)::uuid;
			v_k2 := split_part(v_target.key, ':', 2)::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_staff_execution_authorities where profile_id = v_k1 and staff_agent_id = v_k2 for key share;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_staff_execution_authorities where profile_id = v_k1 and staff_agent_id = v_k2 for share;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_staff_execution_authorities where profile_id = v_k1 and staff_agent_id = v_k2 for no key update;
			else
				perform 1 from public.qorpera_staff_execution_authorities where profile_id = v_k1 and staff_agent_id = v_k2 for update;
			end if;
		elsif p_rank = 7 and v_target.tbl = 'qorpera_company_path_grants' then
			v_k1 := v_target.key::uuid;
			if v_target.strength = 1 then
				perform 1 from public.qorpera_company_path_grants g
				join public.qorpera_company_path_resources r on r.id = g.resource_id
				where g.id = v_k1 and r.environment_id = p_environment_id for key share of g;
			elsif v_target.strength = 2 then
				perform 1 from public.qorpera_company_path_grants g
				join public.qorpera_company_path_resources r on r.id = g.resource_id
				where g.id = v_k1 and r.environment_id = p_environment_id for share of g;
			elsif v_target.strength = 3 then
				perform 1 from public.qorpera_company_path_grants g
				join public.qorpera_company_path_resources r on r.id = g.resource_id
				where g.id = v_k1 and r.environment_id = p_environment_id for no key update of g;
			else
				perform 1 from public.qorpera_company_path_grants g
				join public.qorpera_company_path_resources r on r.id = g.resource_id
				where g.id = v_k1 and r.environment_id = p_environment_id for update of g;
			end if;
		else
			raise exception 'Folder lock target table % at rank % is unknown', v_target.tbl, p_rank using errcode = 'XX000';
		end if;
		get diagnostics v_count = row_count;
		if v_count = 0 and v_target.required then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
	end loop;
end $$;

create or replace function public.qorpera_folder_run_enter(
	p_environment_id uuid, p_profile_id uuid, p_actor jsonb, p_targets jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_resolved jsonb;
	v_fence bigint;
	v_targets jsonb;
	v_ranks smallint[];
	v_t0 jsonb;
	v_fast_targets boolean := false;
	v_lock_profile boolean := false;
	v_profile_required boolean := false;
begin
	if p_actor ->> 'kind' is distinct from 'run' or p_actor - array['kind','runId','jobId','runnerId','assignmentId'] <> '{}'::jsonb
		or coalesce(p_actor ->> 'runId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'jobId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'runnerId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or coalesce(p_actor ->> 'assignmentId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
		raise exception 'Folder actor is invalid' using errcode = '22023';
	end if;
	if jsonb_typeof(p_targets) is distinct from 'array' then
		raise exception 'Folder lock targets are malformed' using errcode = 'XX000';
	end if;
	if p_targets = '[]'::jsonb then
		v_fast_targets := true;
	elsif jsonb_array_length(p_targets) = 1 then
		v_t0 := p_targets -> 0;
		if jsonb_typeof(v_t0) = 'object' and v_t0 ->> 'rank' = '0' and v_t0 ->> 'tbl' = 'qorpera_profiles'
			and v_t0 ->> 'mode' = 'keyshare' and v_t0 ->> 'key' = p_profile_id::text then
			v_fast_targets := true;
			v_lock_profile := true;
			v_profile_required := coalesce((v_t0 ->> 'required')::boolean, false);
		end if;
	end if;
	if not v_fast_targets and exists (select 1 from jsonb_array_elements(p_targets) t
		where jsonb_typeof(t) <> 'object' or coalesce(t ->> 'rank', '') !~ '^[0-7]$' or t ->> 'tbl' is null or t ->> 'key' is null
			or coalesce(t ->> 'mode', '') not in ('keyshare','share','nokeyupdate','update')
			or (t ->> 'rank' = '0') <> (t ->> 'tbl' = 'qorpera_profiles')
			or (t ->> 'tbl' = 'qorpera_profiles' and (t ->> 'mode' <> 'keyshare' or t ->> 'key' <> p_profile_id::text))
			or (t ->> 'rank' in ('6','7') and t ->> 'mode' <> 'keyshare')) then
		raise exception 'Folder lock targets are malformed' using errcode = 'XX000';
	end if;
	if public.qorpera_company_execution_paused(p_profile_id) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	perform 1 from public.qorpera_runner_jobs where id = (p_actor ->> 'jobId')::uuid and run_id = (p_actor ->> 'runId')::uuid
	for key share;
	if not found then raise exception 'Run is unavailable' using errcode = '42501'; end if;
	select revision into v_fence from public.qorpera_folder_fences where profile_id = p_profile_id for key share;
	if not found then raise exception 'Company folder is unavailable' using errcode = '42501'; end if;
	if public.qorpera_company_execution_paused(p_profile_id) then
		raise exception 'Company execution is paused' using errcode = '55000';
	end if;
	v_resolved := public.qorpera_folder_run_resolve(p_environment_id, p_profile_id, p_actor);
	if v_fast_targets and coalesce(v_resolved ->> 'wakeKind', '') not in ('routine', 'room') then
		if v_lock_profile then
			perform 1 from public.qorpera_profiles where id = p_profile_id for key share;
			if not found and v_profile_required then
				raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
			end if;
		end if;
		perform 1 from public.qorpera_profile_members
		where profile_id = p_profile_id and user_id = (v_resolved ->> 'requesterUserId')::uuid
		for key share;
		if not found then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
		perform 1 from public.qorpera_profile_staff
		where profile_id = p_profile_id and staff_agent_id = (v_resolved ->> 'staffAgentId')::uuid
		for key share;
		if not found then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
		return (v_resolved - 'lockTargets' - 'attribution') || jsonb_build_object('fenceRevision', v_fence);
	end if;
	v_targets := coalesce(v_resolved -> 'lockTargets', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('rank', 1,
		'tbl', 'qorpera_profile_members', 'key', p_profile_id::text || ':' || (v_resolved ->> 'requesterUserId'),
		'mode', 'keyshare', 'required', true)) || p_targets;
	select coalesce(array_agg(distinct (t ->> 'rank')::smallint), '{}') into v_ranks
	from jsonb_array_elements(v_targets) t;
	if 0::smallint = any (v_ranks) then
		perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 0::smallint, 0::smallint); end if;
	if 1::smallint = any (v_ranks) then
		perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 1::smallint); end if;
	if 2::smallint = any (v_ranks) then
		perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 2::smallint, 2::smallint); end if;
	if 3::smallint = any (v_ranks) then
		perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 3::smallint); end if;
	if 4::smallint = any (v_ranks) or 5::smallint = any (v_ranks) then
		perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 4::smallint, 5::smallint); end if;
	if 6::smallint = any (v_ranks) then
		perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 6::smallint); end if;
	if 7::smallint = any (v_ranks) then
		perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 7::smallint); end if;
	return (v_resolved - 'lockTargets' - 'attribution') || jsonb_build_object('fenceRevision', v_fence);
end $$;

create or replace function public.qorpera_folder_list(
	p_environment_id uuid, p_actor jsonb, p_parent text, p_after text, p_limit integer, p_recursive boolean default false
)
returns jsonb
language plpgsql
stable security definer
set search_path = ''
as $$
declare
	v_kind text := p_actor ->> 'kind';
	v_auth jsonb;
	v_profile uuid;
	v_last_seq bigint;
	v_parent_key text;
	v_parent_sha bytea;
	v_prefix_lo text;
	v_prefix_hi text;
	v_after text;
	v_code_host boolean;
	v_is_agent boolean;
	v_entries jsonb;
	v_next text;
begin
	if not public.qorpera_folder_caller_allowed(p_actor) then
		raise exception 'Folder core authority is required' using errcode = '42501';
	end if;
	v_auth := public.qorpera_folder_read_actor(p_environment_id, p_actor);
	if p_limit is null or p_limit not between 1 and 1000 or not public.qorpera_company_path_valid(coalesce(p_parent, ''), true)
		or (p_after is not null and not public.qorpera_company_path_valid(p_after)) then
		raise exception 'Listing is invalid' using errcode = '22023';
	end if;
	select f.profile_id, k.last_seq
	into v_profile, v_last_seq
	from public.qorpera_folder_clocks k
	join public.qorpera_company_files f on f.environment_id = k.environment_id
	where k.environment_id = p_environment_id and f.core = 'folder-v2';
	if not found then
		raise exception 'Company folder is unavailable' using errcode = '42501';
	end if;

	v_parent_key := public.qorpera_folder_key(coalesce(p_parent, ''));
	v_parent_sha := extensions.digest(v_parent_key, 'sha256');
	v_prefix_lo := v_parent_key || '/';
	v_prefix_hi := v_parent_key || '0';
	v_after := case when p_after is not null then public.qorpera_folder_key(p_after) end;
	v_code_host := coalesce(v_auth -> 'view' ->> 'kind' = 'code_host', false);
	v_is_agent := coalesce(v_auth ->> 'kind' = 'staff_agent', false);

	if v_kind = 'platform' then
		if not p_recursive then
			with page as materialized (
				select e.path, e.key_text, e.kind, e.version, c.seq as commit_seq,
					e.manifest_sha256, e.file_sha256, e.bytes, e.media_type, e.executable, e.updated_at, e.target
				from public.qorpera_folder_entries e
				join public.qorpera_folder_commits c on c.id = e.commit_id
				where e.environment_id = p_environment_id and e.kind <> 'claim'
					and e.parent_key_sha256 = v_parent_sha
					and (v_after is null or e.key_text > v_after collate "C")
				order by e.key_text
				limit p_limit
			)
			select coalesce((
					select jsonb_agg(
						jsonb_strip_nulls(jsonb_build_object(
							'path', p.path, 'kind', p.kind, 'version', p.version, 'seq', p.commit_seq,
							'manifestSha256', p.manifest_sha256, 'fileSha256', p.file_sha256, 'bytes', p.bytes,
							'mediaType', p.media_type, 'executable', p.executable, 'updatedAt', p.updated_at,
							'target', case when p.kind = 'symlink' then p.target end
						))
						order by p.key_text)
					from page p), '[]'::jsonb),
				case when (select count(*) from page) = p_limit
					then (select p.path from page p order by p.key_text desc limit 1) end
			into v_entries, v_next;
		else
			with page as materialized (
				select e.path, e.key_text, e.kind, e.version, c.seq as commit_seq,
					e.manifest_sha256, e.file_sha256, e.bytes, e.media_type, e.executable, e.updated_at, e.target
				from public.qorpera_folder_entries e
				join public.qorpera_folder_commits c on c.id = e.commit_id
				where e.environment_id = p_environment_id and e.kind <> 'claim'
					and (v_parent_key = '' or (e.key_text >= v_prefix_lo collate "C" and e.key_text < v_prefix_hi collate "C"))
					and (v_after is null or e.key_text > v_after collate "C")
				order by e.key_text
				limit p_limit
			)
			select coalesce((
					select jsonb_agg(
						jsonb_strip_nulls(jsonb_build_object(
							'path', p.path, 'kind', p.kind, 'version', p.version, 'seq', p.commit_seq,
							'manifestSha256', p.manifest_sha256, 'fileSha256', p.file_sha256, 'bytes', p.bytes,
							'mediaType', p.media_type, 'executable', p.executable, 'updatedAt', p.updated_at,
							'target', case when p.kind = 'symlink' then p.target end
						))
						order by p.key_text)
					from page p), '[]'::jsonb),
				case when (select count(*) from page) = p_limit
					then (select p.path from page p order by p.key_text desc limit 1) end
			into v_entries, v_next;
		end if;
	elsif not p_recursive then
		with rules as materialized (
			select r.rkey collate "C" as rkey,
				r.rkey_prefix collate "C" as rkey_prefix,
				r.rkey_len, r.resource_id, r.path_match, r.scope, r.owner_user_id, r.is_shared, r.allowed, r.receipt
			from public.qorpera_folder_actor_rules(p_environment_id, v_profile, v_auth, 'read') r
		),
		page as materialized (
			select e.path, e.key_text, e.kind, e.version, c.seq as commit_seq,
				e.manifest_sha256, e.file_sha256, e.bytes, e.media_type, e.executable, e.updated_at, e.target,
				cov.receipt
			from public.qorpera_folder_entries e
			join public.qorpera_folder_commits c on c.id = e.commit_id
			cross join lateral (
				select r.scope, r.owner_user_id, r.is_shared, r.allowed, r.receipt
				from rules r
				where r.rkey = e.key_text
					or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(e.key_text, r.rkey_prefix)))
				order by r.rkey_len desc, r.resource_id
				limit 1
			) cov
			where e.environment_id = p_environment_id and e.kind <> 'claim'
				and e.parent_key_sha256 = v_parent_sha
				and (v_after is null or e.key_text > v_after collate "C")
				and (not v_code_host or e.key_text = 'code' or (e.key_text >= 'code/' collate "C" and e.key_text < 'code0' collate "C"))
				and split_part(e.key_text, '/', 1) not in ('credentials', 'secrets')
				and cov.allowed and not cov.is_shared
				and not (
					split_part(e.key_text, '/', 1) = 'members'
					and split_part(e.key_text, '/', 3) = 'private'
					and (cov.scope is distinct from 'member_private'
						or cov.owner_user_id::text is distinct from split_part(e.key_text, '/', 2))
				)
			order by e.key_text
			limit p_limit
		)
		select coalesce((
				select jsonb_agg(
					jsonb_strip_nulls(jsonb_build_object(
						'path', p.path, 'kind', p.kind, 'version', p.version, 'seq', p.commit_seq,
						'manifestSha256', p.manifest_sha256, 'fileSha256', p.file_sha256, 'bytes', p.bytes,
						'mediaType', p.media_type, 'executable', p.executable, 'updatedAt', p.updated_at,
						'target', case when p.kind = 'symlink' then p.target end
					))
					|| case when v_is_agent then jsonb_build_object('authority', p.receipt) else '{}'::jsonb end
					order by p.key_text)
				from page p), '[]'::jsonb),
			case when (select count(*) from page) = p_limit
				then (select p.path from page p order by p.key_text desc limit 1) end
		into v_entries, v_next;
	else
		with rules as materialized (
			select r.rkey collate "C" as rkey,
				r.rkey_prefix collate "C" as rkey_prefix,
				r.rkey_len, r.resource_id, r.path_match, r.scope, r.owner_user_id, r.is_shared, r.allowed, r.receipt
			from public.qorpera_folder_actor_rules(p_environment_id, v_profile, v_auth, 'read') r
		),
		root_ok as materialized (
			select exists (
				select 1 from rules r where r.rkey = '' and r.path_match = 'subtree' and r.allowed and not r.is_shared
			) as ok
		),
		top_allowed as materialized (
			select a.rkey, a.rkey_prefix, a.path_match
			from rules a
			where not (select ok from root_ok)
				and a.allowed and not a.is_shared and a.rkey <> ''
				and not exists (
					select 1 from rules b
					where b.allowed and not b.is_shared and b.path_match = 'subtree' and b.rkey <> ''
						and b.rkey <> a.rkey and starts_with(a.rkey, b.rkey_prefix)
				)
				and (v_after is null
					or (a.path_match = 'exact' and a.rkey > v_after collate "C")
					or (a.path_match = 'subtree' and (a.rkey || '0') collate "C" > v_after collate "C"))
				and (v_parent_key = ''
					or starts_with(a.rkey, v_prefix_lo)
					or (a.path_match = 'subtree' and (a.rkey = v_parent_key collate "C" or starts_with(v_parent_key, a.rkey_prefix))))
			order by a.rkey
		),
		candidates as (
			select e.path, e.key_text, e.kind, e.version, c.seq as commit_seq,
				e.manifest_sha256, e.file_sha256, e.bytes, e.media_type, e.executable, e.updated_at, e.target,
				cov.receipt
			from root_ok rk
			join public.qorpera_folder_entries e on rk.ok and e.environment_id = p_environment_id and e.kind <> 'claim'
			join public.qorpera_folder_commits c on c.id = e.commit_id
			cross join lateral (
				select r.scope, r.owner_user_id, r.is_shared, r.allowed, r.receipt
				from rules r
				where r.rkey = e.key_text
					or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(e.key_text, r.rkey_prefix)))
				order by r.rkey_len desc, r.resource_id
				limit 1
			) cov
			where (v_parent_key = '' or (e.key_text >= v_prefix_lo collate "C" and e.key_text < v_prefix_hi collate "C"))
				and (not v_code_host or e.key_text = 'code' or (e.key_text >= 'code/' collate "C" and e.key_text < 'code0' collate "C"))
				and (v_after is null or e.key_text > v_after collate "C")
				and split_part(e.key_text, '/', 1) not in ('credentials', 'secrets')
				and cov.allowed and not cov.is_shared
				and not (
					split_part(e.key_text, '/', 1) = 'members'
					and split_part(e.key_text, '/', 3) = 'private'
					and (cov.scope is distinct from 'member_private'
						or cov.owner_user_id::text is distinct from split_part(e.key_text, '/', 2))
				)
			union all
			select sub.path, sub.key_text, sub.kind, sub.version, sub.commit_seq,
				sub.manifest_sha256, sub.file_sha256, sub.bytes, sub.media_type, sub.executable, sub.updated_at, sub.target,
				sub.receipt
			from top_allowed ta
			cross join lateral (
				select e.path, e.key_text, e.kind, e.version, c.seq as commit_seq,
					e.manifest_sha256, e.file_sha256, e.bytes, e.media_type, e.executable, e.updated_at, e.target,
					cov.receipt
				from public.qorpera_folder_entries e
				join public.qorpera_folder_commits c on c.id = e.commit_id
				cross join lateral (
					select r.scope, r.owner_user_id, r.is_shared, r.allowed, r.receipt
					from rules r
					where r.rkey = e.key_text
						or (r.path_match = 'subtree' and (r.rkey = '' or starts_with(e.key_text, r.rkey_prefix)))
					order by r.rkey_len desc, r.resource_id
					limit 1
				) cov
				where e.environment_id = p_environment_id and e.kind <> 'claim'
					and e.key_text >= ta.rkey
					and e.key_text < (ta.rkey || '0') collate "C"
					and (e.key_text = ta.rkey or (ta.path_match = 'subtree' and starts_with(e.key_text, ta.rkey_prefix)))
					and (v_parent_key = '' or (e.key_text >= v_prefix_lo collate "C" and e.key_text < v_prefix_hi collate "C"))
					and (not v_code_host or e.key_text = 'code' or (e.key_text >= 'code/' collate "C" and e.key_text < 'code0' collate "C"))
					and (v_after is null or e.key_text > v_after collate "C")
					and split_part(e.key_text, '/', 1) not in ('credentials', 'secrets')
					and cov.allowed and not cov.is_shared
					and not (
						split_part(e.key_text, '/', 1) = 'members'
						and split_part(e.key_text, '/', 3) = 'private'
						and (cov.scope is distinct from 'member_private'
							or cov.owner_user_id::text is distinct from split_part(e.key_text, '/', 2))
					)
				order by e.key_text
				limit p_limit
			) sub
		),
		page as materialized (
			select * from candidates order by key_text limit p_limit
		)
		select coalesce((
				select jsonb_agg(
					jsonb_strip_nulls(jsonb_build_object(
						'path', p.path, 'kind', p.kind, 'version', p.version, 'seq', p.commit_seq,
						'manifestSha256', p.manifest_sha256, 'fileSha256', p.file_sha256, 'bytes', p.bytes,
						'mediaType', p.media_type, 'executable', p.executable, 'updatedAt', p.updated_at,
						'target', case when p.kind = 'symlink' then p.target end
					))
					|| case when v_is_agent then jsonb_build_object('authority', p.receipt) else '{}'::jsonb end
					order by p.key_text)
				from page p), '[]'::jsonb),
			case when (select count(*) from page) = p_limit
				then (select p.path from page p order by p.key_text desc limit 1) end
		into v_entries, v_next;
	end if;

	return jsonb_build_object(
		'schema', 'qorpera.folder-list/v1',
		'asOfSeq', v_last_seq,
		'entries', v_entries,
		'next', v_next
	);
end $$;

create or replace function public.qorpera_append_company_operation(
	p_profile_id uuid, p_environment_id uuid, p_operation_type text, p_entity_id uuid,
	p_entity_version bigint, p_payload jsonb, p_actor_user_id uuid
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_sequence bigint;
	v_content_sha256 text;
begin
	if p_profile_id is null
		or p_operation_type not in ('staff_state', 'session_state', 'session_event')
		or p_entity_id is null
		or p_entity_version is null or p_entity_version < 0
		or p_payload is null or jsonb_typeof(p_payload) <> 'object'
		or octet_length(convert_to(p_payload::text, 'utf8')) not between 2 and 131072
		or p_actor_user_id is null
		or (p_operation_type = 'staff_state' and p_environment_id is not null)
		or (p_operation_type in ('session_state', 'session_event') and p_environment_id is null) then
		raise exception 'company operation is invalid' using errcode = '22023';
	end if;

	v_content_sha256 := encode(
		extensions.digest(
			convert_to(
				jsonb_build_object(
					'operation_type', p_operation_type,
					'entity_id', p_entity_id,
					'entity_version', p_entity_version,
					'payload', p_payload
				)::text,
				'utf8'
			),
			'sha256'
		),
		'hex'
	);

	insert into public.qorpera_profile_operation_clocks (profile_id, last_sequence)
	values (p_profile_id, 1)
	on conflict (profile_id) do update
	set last_sequence = public.qorpera_profile_operation_clocks.last_sequence + 1
	returning last_sequence into v_sequence;

	insert into public.qorpera_company_operations (
		profile_id,
		sequence,
		environment_id,
		operation_type,
		entity_id,
		entity_version,
		content_sha256,
		payload,
		actor_user_id
	)
	values (
		p_profile_id,
		v_sequence,
		p_environment_id,
		p_operation_type,
		p_entity_id,
		p_entity_version,
		v_content_sha256,
		p_payload,
		p_actor_user_id
	);

	return v_sequence;
end $$;

create function pg_temp.fc_perf_patch(p_target regprocedure, p_edits text[])
returns void language plpgsql as $$
declare
	v_definition text := pg_get_functiondef(p_target);
	v_found integer;
begin
	if coalesce(cardinality(p_edits), 0) = 0 or cardinality(p_edits) % 2 <> 0 then
		raise exception '20260930963000 invalid edits for %', p_target;
	end if;
	for i in 1..cardinality(p_edits) / 2 loop
		v_found := (length(v_definition) - length(replace(v_definition, p_edits[2 * i - 1], ''))) / length(p_edits[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930963000 anchor found % time(s) in %, expected 1: %', v_found, p_target, left(p_edits[2 * i - 1], 120);
		end if;
		v_definition := replace(v_definition, p_edits[2 * i - 1], p_edits[2 * i]);
	end loop;
	execute v_definition;
end $$;

select pg_temp.fc_perf_patch('public.qorpera_folder_structured_targets(uuid,jsonb,jsonb)'::regprocedure, array[
$a$	v_profile uuid; v_unit jsonb; v_op text; v_key text; v_entry jsonb; v_staff record; v_room uuid; v_routine uuid;$a$,
$b$	v_profile uuid; v_unit jsonb; v_op text; v_key text; v_to_key text; v_entry jsonb; v_staff record; v_room uuid; v_routine uuid;
	v_has_worker_req boolean := coalesce(current_setting('qorpera.folder_worker', true), '') <> '';$b$,

$a$	for v_unit in select value from jsonb_array_elements(p_units) loop
		v_op := v_unit ->> 'op';$a$,
$b$	for v_unit in select value from jsonb_array_elements(p_units) loop
		v_op := v_unit ->> 'op';
		if not v_has_worker_req and not (v_unit ? 'structured') then
			v_key := public.qorpera_folder_key(coalesce(case when v_op in ('move','copy') then v_unit ->> 'from' else v_unit ->> 'path' end, ''));
			v_to_key := case when v_op in ('move','copy') and v_unit ->> 'to' is not null then public.qorpera_folder_key(v_unit ->> 'to') end;
			if v_key <> 'qorperaos' and not starts_with(v_key, 'qorperaos/')
				and (v_to_key is null or (v_to_key <> 'qorperaos' and not starts_with(v_to_key, 'qorperaos/'))) then
				continue;
			end if;
		end if;$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_structured_decide(uuid,jsonb,uuid,integer,jsonb,text,text)'::regprocedure, array[
$a$	v_op text := p_unit ->> 'op'; v_profile uuid; v_key text; v_row public.qorpera_folder_entries%rowtype;$a$,
$b$	v_op text := p_unit ->> 'op'; v_profile uuid; v_key text; v_to_key text; v_row public.qorpera_folder_entries%rowtype;$b$,

$a$begin
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id;
	v_key := public.qorpera_folder_key(p_eff_path);$a$,
$b$begin
	v_key := public.qorpera_folder_key(p_eff_path);
	v_to_key := case when p_eff_to is not null then public.qorpera_folder_key(p_eff_to) end;
	if v_key <> 'qorperaos' and not starts_with(v_key, 'qorperaos/')
		and (v_to_key is null or (v_to_key <> 'qorperaos' and not starts_with(v_to_key, 'qorperaos/')))
		and not (p_unit ? 'structured')
		and coalesce(current_setting('qorpera.folder_memory', true), '') = ''
		and coalesce(current_setting('qorpera.folder_worker', true), '') = '' then
		return jsonb_build_object('ok', true);
	end if;
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id;$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_structured_apply(uuid,uuid,integer,jsonb,text,text)'::regprocedure, array[
$a$	v_p15_found boolean; v_p15_status text; v_p15_retired boolean; v_p15_owner_active boolean;
begin
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id;$a$,
$b$	v_p15_found boolean; v_p15_status text; v_p15_retired boolean; v_p15_owner_active boolean;
	v_to_key text;
begin
	v_key := public.qorpera_folder_key(p_eff_path);
	v_to_key := case when p_eff_to is not null then public.qorpera_folder_key(p_eff_to) end;
	if v_key <> 'qorperaos' and not starts_with(v_key, 'qorperaos/')
		and (v_to_key is null or (v_to_key <> 'qorperaos' and not starts_with(v_to_key, 'qorperaos/')))
		and not (p_unit ? 'structured') then
		return;
	end if;
	select profile_id into v_profile from public.qorpera_company_files where environment_id = p_environment_id;$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_structured_review_class(uuid,jsonb,jsonb,text,text)'::regprocedure, array[
$a$	v_entries jsonb := public.qorpera_company_state_entries(p_unit);
	v_rel text;
	v_to_rel text;
begin
	if v_op in ('delete', 'move') then
		v_rel := public.qorpera_os_relative(public.qorpera_folder_key(p_eff_path));
		v_to_rel := case when p_eff_to is not null then public.qorpera_os_relative(public.qorpera_folder_key(p_eff_to)) end;$a$,
$b$	v_entries jsonb;
	v_rel text;
	v_to_rel text;
begin
	v_rel := public.qorpera_os_relative(public.qorpera_folder_key(p_eff_path));
	v_to_rel := case when p_eff_to is not null then public.qorpera_os_relative(public.qorpera_folder_key(p_eff_to)) end;
	if v_rel is null and v_to_rel is null and not (p_unit ? 'structured') then
		return 'plain';
	end if;
	if v_op in ('delete', 'move') then$b$,

$a$	for v_file in select * from public.qorpera_company_state_unit_files(p_unit, p_eff_path) loop$a$,
$b$	v_entries := public.qorpera_company_state_entries(p_unit);
	for v_file in select * from public.qorpera_company_state_unit_files(p_unit, p_eff_path) loop$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_open_upload(uuid,jsonb,text)'::regprocedure, array[
$a$	select array_agg(o.sha256) into v_candidates from public.qorpera_profile_objects o
	join public.qorpera_folder_upload_intent_objects i on i.intent_id = v_intent.id and i.sha256 = o.sha256 and i.bytes = o.bytes
	where o.profile_id = v_profile;
	select coalesce(jsonb_agg(p.sha256 order by p.sha256 collate "C"), '[]'::jsonb) into v_present from ($a$,
$b$	select array_agg(o.sha256) into v_candidates from public.qorpera_profile_objects o
	join public.qorpera_folder_upload_intent_objects i on i.intent_id = v_intent.id and i.sha256 = o.sha256 and i.bytes = o.bytes
	where o.profile_id = v_profile;
	if v_candidates is null or cardinality(v_candidates) = 0 then
		v_present := '[]'::jsonb;
	else
	select coalesce(jsonb_agg(p.sha256 order by p.sha256 collate "C"), '[]'::jsonb) into v_present from ($b$,

$a$	if exists (select 1 from jsonb_array_elements_text(v_present) s where public.qorpera_folder_object_marked(v_profile, s)) then
		perform public.qorpera_folder_object_collecting(); end if;
	update public.qorpera_folder_upload_intent_objects set held = true
	where intent_id = v_intent.id and sha256 in (select jsonb_array_elements_text(v_present));$a$,
$b$	if v_present <> '[]'::jsonb then
		if exists (select 1 from jsonb_array_elements_text(v_present) s where public.qorpera_folder_object_marked(v_profile, s)) then
			perform public.qorpera_folder_object_collecting(); end if;
		update public.qorpera_folder_upload_intent_objects set held = true
		where intent_id = v_intent.id and sha256 in (select jsonb_array_elements_text(v_present));
	end if;
	end if;$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_run_resolve(uuid,uuid,jsonb)'::regprocedure, array[
$a$	if v_run.session_id is not null and not exists (select 1 from public.qorpera_shared_sessions session
		where session.id = v_run.session_id and session.audience_kind = v_run.audience_kind
			and session.audience_user_id is not distinct from v_run.audience_user_id) then
		raise exception 'Run session is unavailable' using errcode = '42501'; end if;
	if cardinality(v_run.input_ids) > 0 and exists (select 1 from unnest(v_run.input_ids) i(id)
		where not exists (select 1 from public.qorpera_session_inputs input where input.id = i.id and input.session_id = v_run.session_id
			and input.execution_run_id = v_run.id and input.author_user_id = v_run.requested_by_user_id
			and input.runtime_bundle_id = v_run.runtime_bundle_id and input.runtime_bundle_sha256 = v_run.runtime_bundle_sha256)) then
		raise exception 'Run inputs are unavailable' using errcode = '42501'; end if;
	v_worker := public.qorpera_run_worker(v_run.id);$a$,
$b$	if v_run.session_id is not null then
		if not exists (select 1 from public.qorpera_shared_sessions session
			where session.id = v_run.session_id and session.audience_kind = v_run.audience_kind
				and session.audience_user_id is not distinct from v_run.audience_user_id) then
			raise exception 'Run session is unavailable' using errcode = '42501';
		end if;
	end if;
	if coalesce(cardinality(v_run.input_ids), 0) = 1 then
		if not exists (select 1 from public.qorpera_session_inputs input
			where input.id = v_run.input_ids[1] and input.session_id = v_run.session_id
				and input.execution_run_id = v_run.id and input.author_user_id = v_run.requested_by_user_id
				and input.runtime_bundle_id = v_run.runtime_bundle_id and input.runtime_bundle_sha256 = v_run.runtime_bundle_sha256) then
			raise exception 'Run inputs are unavailable' using errcode = '42501';
		end if;
	elsif coalesce(cardinality(v_run.input_ids), 0) > 1 then
		if exists (select 1 from unnest(v_run.input_ids) i(id)
			where not exists (select 1 from public.qorpera_session_inputs input where input.id = i.id and input.session_id = v_run.session_id
				and input.execution_run_id = v_run.id and input.author_user_id = v_run.requested_by_user_id
				and input.runtime_bundle_id = v_run.runtime_bundle_id and input.runtime_bundle_sha256 = v_run.runtime_bundle_sha256)) then
			raise exception 'Run inputs are unavailable' using errcode = '42501';
		end if;
	end if;
	if v_wake.wake_kind = 'agent' and v_wake.source_kind = 'worker-dispatch' then
		select worker.* into v_worker from public.qorpera_runtime_workers worker where worker.id = v_wake.source_id;
	end if;$b$
]);

create or replace function public.qorpera_folder_wake_authorized(p_wake public.qorpera_wake_occurrences)
returns boolean
language plpgsql
stable security definer
set search_path = ''
as $$
declare
	v_ancestry jsonb;
	v_standing_version bigint := public.qorpera_wake_standing_sponsor_version(p_wake);
	v_p31_mark public.qorpera_folder_human_task_wakes%rowtype;
	v_file_actor uuid;
	v_root uuid;
begin
	if v_standing_version is null or p_wake.wake_kind not in ('human','first-run','routine','room','agent') then
		return false;
	end if;
	if p_wake.source_kind in ('company-file', 'event', 'human-task', 'code-change', 'app-unhealthy', 'data-change')
		or (p_wake.parent_run_id is not null and public.qorpera_run_follows_listener(p_wake.parent_run_id)) then
		if public.qorpera_sponsor_version_is_chatgpt_plan(p_wake.sponsor_binding_id, p_wake.sponsor_version) then
			return false;
		end if;
	end if;
	if p_wake.source_kind = 'company-file' then
		if not exists (select 1 from public.qorpera_folder_commits c
			where c.id = p_wake.source_id and c.environment_id = p_wake.environment_id and c.seq is not null) then
			return false;
		end if;
		if p_wake.run_id is null and not public.qorpera_folder_file_wake_readable(p_wake) then
			return false;
		end if;
	elsif p_wake.source_kind = 'event' then
		if not exists (select 1 from public.qorpera_event_hooks hook where hook.id = p_wake.source_id
			and hook.profile_id = p_wake.profile_id and hook.environment_id = p_wake.environment_id and hook.status <> 'removed') then
			return false;
		end if;
	elsif p_wake.source_kind = 'app-unhealthy' then
		if not exists (select 1 from public.qorpera_company_sites site
			where site.id = p_wake.source_id and site.profile_id = p_wake.profile_id
				and site.environment_id = p_wake.environment_id) then
			return false;
		end if;
	elsif p_wake.source_kind = 'code-change' then
		if not exists (
			select 1 from public.qorpera_coding_repository_grants g
			where g.environment_id = p_wake.environment_id and g.staff_agent_id = p_wake.staff_agent_id and g.enabled
				and lower((g.repository ->> 'owner') || '/' || (g.repository ->> 'name'))
					= lower(coalesce(p_wake.payload ->> 'repo', ''))) then
			return false;
		end if;
	elsif p_wake.source_kind = 'data-change' then
		if not public.qorpera_folder_actor_allowed(
			p_wake.environment_id, p_wake.profile_id,
			jsonb_build_object('kind', 'staff_agent', 'staffAgentId', p_wake.staff_agent_id,
				'requesterUserId', p_wake.requested_by_user_id,
				'audience', jsonb_build_object('kind', 'company'), 'sessionKind', 'in_house'),
			'data/' || coalesce(p_wake.payload ->> 'database', ''), 'read') then
			return false;
		end if;
	end if;
	if not public.qorpera_sponsor_serves_requester(p_wake.profile_id, p_wake.sponsor_binding_id, p_wake.sponsor_version,
		p_wake.requested_by_user_id) then
		return false;
	end if;
	if p_wake.wake_schema <> 'qorpera.wake-envelope/v1' then return false; end if;
	if p_wake.parent_run_id is not null then
		if not exists (select 1 from public.qorpera_execution_runs
			where id = p_wake.parent_run_id and profile_id = p_wake.profile_id and environment_id = p_wake.environment_id) then
			return false;
		end if;
	end if;
	if not exists (select 1 from public.qorpera_profile_members where profile_id = p_wake.profile_id
		and user_id = p_wake.requested_by_user_id) then
		return false;
	end if;
	if not exists (select 1 from public.qorpera_profile_staff where profile_id = p_wake.profile_id
		and staff_agent_id = p_wake.staff_agent_id and version >= p_wake.staff_version and employment_status = 'active') then
		return false;
	end if;
	if p_wake.session_id is not null then
		if not exists (select 1 from public.qorpera_shared_sessions
			where id = p_wake.session_id and profile_id = p_wake.profile_id and environment_id = p_wake.environment_id
				and (staff_agent_id = p_wake.staff_agent_id::text or ((p_wake.wake_kind = 'room' or ((p_wake.source_kind in ('worker-completion', 'machine-event') or p_wake.source_kind = 'machine-checkin')
					and public.qorpera_company_room_session_staff(id, p_wake.staff_agent_id))) and staff_agent_id is null
					and execution_scope ->> 'roomId' is not null)) and status = 'open'
				and (p_wake.wake_kind <> 'routine' or (staff_version <= p_wake.staff_version and not
					(coalesce(execution_scope ->> 'agentThread','') <> 'true'
						and execution_scope ?| array['autonomousLabel','roomId','group','parentSession'])))) then
			return false;
		end if;
	end if;
	if p_wake.wake_kind = 'routine' then
		if p_wake.session_id is null then
			if not exists (
				select 1 from public.qorpera_cloud_routine_versions v, lateral jsonb_array_elements(v.triggers) t(value)
				where v.routine_id = p_wake.routine_id and v.version = p_wake.routine_version
					and t.value ->> 'id' = p_wake.trigger_id and public.qorpera_cloud_routine_trigger_valid(t.value)
					and t.value ->> 'replyPolicy' in ('optional','silent')) then
				return false;
			end if;
		end if;
		if not exists (
			select 1 from public.qorpera_cloud_routines r join public.qorpera_cloud_routine_versions v
				on v.routine_id = r.id and (v.version = r.current_version or (public.qorpera_wake_run_live(p_wake.run_id)
					and exists (select 1 from public.qorpera_cloud_routine_versions cur where cur.routine_id = r.id
						and cur.version = r.current_version and cur.staff_agent_id = v.staff_agent_id)))
			where r.id = p_wake.routine_id and (r.status = 'active' or (r.status = 'expired' and r.expired_while_active)
				or (r.status = 'concluded' and r.concluded_by_run_id = p_wake.run_id))
				and v.version = p_wake.routine_version
				and v.created_by_user_id = p_wake.requested_by_user_id and v.staff_agent_id = p_wake.staff_agent_id
				and v.sponsor_binding_id = p_wake.sponsor_binding_id
				and public.qorpera_sponsor_version_follows(v.sponsor_binding_id, v.sponsor_version, v_standing_version)) then
			return false;
		end if;
	elsif p_wake.wake_kind = 'room' then
		if p_wake.source_kind <> 'room' or p_wake.session_id is null then
			return false;
		end if;
		if not exists (
			select 1 from public.qorpera_company_rooms room
			join public.qorpera_company_room_members agent on agent.room_id = room.id and agent.principal_kind = 'staff_agent'
				and agent.principal_id = p_wake.staff_agent_id and agent.status = 'active'
			join public.qorpera_company_room_members poster on poster.room_id = room.id and poster.principal_kind = 'member'
				and poster.principal_id = p_wake.requested_by_user_id and poster.status = 'active'
			join public.qorpera_session_inputs input on input.id = p_wake.source_id and input.session_id = room.session_id
			where room.session_id = p_wake.session_id and room.profile_id = p_wake.profile_id and room.status = 'active') then
			return false;
		end if;
	end if;
	if p_wake.wake_kind = 'agent' then
		if p_wake.source_kind = 'worker-dispatch' then
			if exists (select 1 from public.qorpera_runtime_workers w
					where w.id = p_wake.source_id and w.species = 'coding')
				and not exists (select 1 from public.qorpera_runtime_workers w
					where w.id = p_wake.source_id and w.species = 'coding' and w.profile_id = p_wake.profile_id
						and w.owner_sponsor_binding_id = p_wake.sponsor_binding_id
						and public.qorpera_sponsor_version_follows(w.owner_sponsor_binding_id, w.owner_sponsor_version, p_wake.sponsor_version)
						and exists (select 1 from public.qorpera_profile_members m where m.profile_id = w.profile_id and m.user_id = w.owner_user_id)) then
				return false;
			end if;
			if p_wake.parent_run_id is null and exists (
				select 1 from public.qorpera_runtime_workers w
				join public.qorpera_surface_sessions s on s.id = w.surface_session_id and s.profile_id = w.profile_id
				where w.id = p_wake.source_id and w.species = 'coding'
					and w.profile_id = p_wake.profile_id and w.environment_id = p_wake.environment_id
					and (p_wake.run_id is not null or s.state in ('running', 'reconciling_running'))) then
				v_ancestry := public.qorpera_worker_wake_ancestry(p_wake);
				return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
					and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
			end if;
		elsif p_wake.source_kind = 'light-ask' then
			if p_wake.parent_run_id is not null or p_wake.session_id is not null then
				return false;
			end if;
			if not exists (select 1 from public.qorpera_light_asks a where a.id = p_wake.source_id and a.wake_id = p_wake.id
				and a.profile_id = p_wake.profile_id and a.environment_id = p_wake.environment_id
				and a.requested_by_user_id = p_wake.requested_by_user_id
				and (p_wake.run_id is not null or (a.state = 'woken'
					and public.qorpera_light_ask_expires_at(a.created_at) > clock_timestamp()))) then
				return false;
			end if;
			v_ancestry := public.qorpera_wake_ancestry(null, null, p_wake.staff_agent_id, p_wake.id);
			return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
				and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
		elsif p_wake.source_kind = 'surface-session' then
			if p_wake.parent_run_id is not null or p_wake.session_id is not null then
				return false;
			end if;
			if not exists (
				select 1 from public.qorpera_surface_sessions s
				where s.id = p_wake.source_id
					and s.profile_id = p_wake.profile_id
					and s.wake_id = p_wake.id
					and (p_wake.run_id is not null or s.state in ('running', 'reconciling_running'))) then
				return false;
			end if;
			v_ancestry := public.qorpera_wake_ancestry(null, null, p_wake.staff_agent_id, p_wake.id);
			return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
				and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
		elsif p_wake.source_kind = 'surface-escalation' then
			if p_wake.parent_run_id is not null then
				return false;
			end if;
			if not exists (
				select 1 from public.qorpera_surface_escalations e
				where e.id = p_wake.source_id
					and e.profile_id = p_wake.profile_id
					and (e.wake_id is null or e.wake_id = p_wake.id)) then
				return false;
			end if;
			v_ancestry := public.qorpera_wake_ancestry(null, null, p_wake.staff_agent_id, p_wake.id);
			return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
				and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
		elsif p_wake.source_kind = 'human-task' then
			v_p31_mark := public.qorpera_folder_human_task_wake_marker(p_wake);
			if p_wake.parent_run_id is not null or v_p31_mark.id is null
				or (p_wake.run_id is null and not public.qorpera_folder_human_task_wake_fits(p_wake, v_p31_mark)) then
				return false;
			end if;
			v_ancestry := public.qorpera_wake_ancestry(null, v_p31_mark.actor_staff_agent_id, p_wake.staff_agent_id, p_wake.id);
			return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
				and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
		end if;
		if p_wake.parent_run_id is null then return false; end if;
		if not exists (select 1 from public.qorpera_execution_runs where id = p_wake.parent_run_id and profile_id = p_wake.profile_id
			and environment_id = p_wake.environment_id) then
			return false;
		end if;
		if not public.qorpera_folder_parent_reads_allowed(p_wake) then return false; end if;
		if p_wake.source_kind = 'coworker' then v_ancestry := public.qorpera_coworker_wake_ancestry(p_wake);
		elsif p_wake.source_kind in ('worker-dispatch','worker-completion') then v_ancestry := public.qorpera_worker_wake_ancestry(p_wake);
		elsif p_wake.source_kind = 'machine-event' then v_ancestry := public.qorpera_machine_wake_ancestry(p_wake);
		elsif p_wake.source_kind = 'machine-checkin' then v_ancestry := public.qorpera_machine_checkin_ancestry(p_wake);
		elsif p_wake.source_kind = 'office-activation' then
			v_ancestry := public.qorpera_office_activation_wake_ancestry(p_wake);
		else return false; end if;
	else
		if p_wake.source_kind = 'company-file' then
			select case when c.actor_kind = 'staff_agent' then c.actor_id end
			into v_file_actor
			from public.qorpera_folder_commits c where c.id = p_wake.source_id;
		end if;
		v_root := coalesce(p_wake.file_event_id, case when p_wake.source_kind = 'company-file' then p_wake.source_id end, p_wake.id);
		if p_wake.parent_run_id is null and v_file_actor is null then
			return p_wake.staff_agent_id is not null
				and v_root is not null
				and p_wake.causal_root_id = v_root
				and coalesce(p_wake.causal_agent_ids = array[p_wake.staff_agent_id], false);
		end if;
		v_ancestry := public.qorpera_wake_ancestry(p_wake.parent_run_id, v_file_actor, p_wake.staff_agent_id, v_root);
	end if;
	return coalesce(v_ancestry ->> 'rootId' = p_wake.causal_root_id::text
		and v_ancestry -> 'agentIds' = to_jsonb(p_wake.causal_agent_ids), false);
end $$;

select pg_temp.fc_perf_patch('public.qorpera_folder_send_coworker_message(jsonb,uuid,text,text,boolean)'::regprocedure, array[
$a$	perform public.qorpera_folder_complete_run_receipt(p_binding, v_receipt_id, v_digest, v_result, null);
	return v_result;$a$,
$b$	if pg_column_size(v_result) > 65536 then
		raise exception 'native tool completion is invalid' using errcode = '22023';
	end if;
	update public.qorpera_run_operation_receipts
	set status = 'completed', result = v_result, folder_commit_id = null, completed_at = statement_timestamp()
	where id = v_receipt_id and run_id = v_run.id and status = 'executing';
	if not found then
		raise exception 'run operation requires recovery review' using errcode = '55000';
	end if;
	return v_result;$b$
]);

select pg_temp.fc_perf_patch('public.qorpera_folder_commit(uuid,jsonb,text,jsonb,uuid,uuid)'::regprocedure, array[
$a$	v_proposal public.qorpera_folder_proposals%rowtype; v_proposal_refused boolean := false; v_bytes_actor jsonb := p_actor;
begin$a$,
$b$	v_proposal public.qorpera_folder_proposals%rowtype; v_proposal_refused boolean := false; v_bytes_actor jsonb := p_actor;
	v_has_write boolean := false; v_has_object_op boolean := false; v_struct_targets jsonb;
	v_needs_structured_verify boolean := false; v_unit_is_os boolean; v_ranks smallint[] := '{}'; v_bad_67 boolean;
	v_lock_i integer; v_lock_sha bytea;
	v_has_memory_req boolean := coalesce(current_setting('qorpera.folder_memory', true), '') <> '';
begin$b$,

$a$		if jsonb_typeof(v_unit) is distinct from 'object' or v_op is null
			or v_op not in ('write','mkdir','new_folder','delete','move','copy','symlink') then
			raise exception 'Change set unit % is invalid', v_no using errcode = '22023'; end if;$a$,
$b$		if jsonb_typeof(v_unit) is distinct from 'object' or v_op is null
			or v_op not in ('write','mkdir','new_folder','delete','move','copy','symlink') then
			raise exception 'Change set unit % is invalid', v_no using errcode = '22023'; end if;
		if v_op = 'write' then v_has_write := true; v_has_object_op := true;
		elsif v_op in ('new_folder','copy') then v_has_object_op := true; end if;$b$,

$a$		if v_path is null or not public.qorpera_company_path_valid(v_path)
			or (v_op in ('move','copy') and (v_to is null or not public.qorpera_company_path_valid(v_to)))
			or (v_op not in ('move','copy') and v_to is not null)
			or (v_op = 'write' and jsonb_typeof(v_unit -> 'file') is distinct from 'object')
			-- 20260930380000 (LK1): a link's target is text; its length is an outcome.
			or (v_op = 'symlink' and jsonb_typeof(v_unit -> 'target') is distinct from 'string')
			or (v_op = 'new_folder' and (jsonb_typeof(v_unit -> 'contents') is distinct from 'array'
				or jsonb_array_length(v_unit -> 'contents') > 10000
				or exists (select 1 from jsonb_array_elements(v_unit -> 'contents') c
					where jsonb_typeof(c.value) is distinct from 'object' or c.value ->> 'path' is null
						or not public.qorpera_company_path_valid(v_path || '/' || (c.value ->> 'path'))))) then
			raise exception 'Change set unit % is invalid', v_no using errcode = '22023'; end if;$a$,
$b$		if v_path is null or not public.qorpera_company_path_valid(v_path)
			or (v_op in ('move','copy') and (v_to is null or not public.qorpera_company_path_valid(v_to)))
			or (v_op not in ('move','copy') and v_to is not null)
			or (v_op = 'write' and jsonb_typeof(v_unit -> 'file') is distinct from 'object')
			-- WHY: 20260930380000 activation guard asserts this marker in prosrc
			or (v_op = 'symlink' and jsonb_typeof(v_unit -> 'target') is distinct from 'string') then
			raise exception 'Change set unit % is invalid', v_no using errcode = '22023';
		end if;
		if v_op = 'new_folder' then
			if jsonb_typeof(v_unit -> 'contents') is distinct from 'array'
				or jsonb_array_length(v_unit -> 'contents') > 10000
				or exists (select 1 from jsonb_array_elements(v_unit -> 'contents') c
					where jsonb_typeof(c.value) is distinct from 'object' or c.value ->> 'path' is null
						or not public.qorpera_company_path_valid(v_path || '/' || (c.value ->> 'path'))) then
				raise exception 'Change set unit % is invalid', v_no using errcode = '22023';
			end if;
		end if;$b$,

$a$	if v_actor_kind = 'member' then
		v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
			'key', v_file.profile_id::text || ':' || v_actor_id::text, 'mode', 'keyshare', 'required', true));
	elsif v_actor_kind = 'run' or (v_actor_kind = 'view' and v_resolved ->> 'kind' = 'staff_agent') then
		v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
			'key', v_file.profile_id::text || ':' || (v_resolved ->> 'requesterUserId'), 'mode', 'keyshare', 'required', true));
	elsif v_actor_kind = 'view' and v_resolved ->> 'kind' = 'member' then -- 20260930446000
		v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
			'key', v_file.profile_id::text || ':' || v_actor_id::text, 'mode', 'keyshare', 'required', true));
	end if;
	v_targets := v_targets || coalesce((select jsonb_agg(to_jsonb(t))
			from public.qorpera_folder_structured_targets(p_environment_id, v_hook_actor, p_units) t), '[]'::jsonb);
	-- 20260930110000 (M1a): a memory commit's generations (rank 11, FOR SHARE).
	v_targets := v_targets || public.qorpera_folder_memory_targets(p_environment_id, p_operation_key);
	-- 20260930441000 (M3): a message erase's member, C's owner row and C's session row.
	v_targets := v_targets || public.qorpera_memory_message_erase_targets(p_environment_id, p_operation_key);

	-- Every target names a rank 0-9 (or 11: a session the apply step writes, FOR UPDATE, or one whose memory generation a
	-- memory commit checks, FOR SHARE; 20260930110000), a table, a key and a
	-- known mode; anything else is a defect, never a silent skip.
	-- Rank 0 is the company row, KEY SHARE, and the company row is rank 0 only: an old copy of a hook that still asks
	-- for it later (the #462 deadlock) fails loudly (C1B "C1b-3: views" §4).
	if exists (select 1 from jsonb_array_elements(v_targets) t
		where jsonb_typeof(t) <> 'object' or coalesce(t ->> 'rank', '') !~ '^([0-9]|11)$' or t ->> 'tbl' is null or t ->> 'key' is null
			or (t ->> 'rank' = '11') <> (t ->> 'tbl' = 'qorpera_shared_sessions')
			or (t ->> 'rank' = '11' and (t ->> 'mode' not in ('update','share') /* 20260930110000 (M1a) */
				or coalesce(t ->> 'key', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
			or coalesce(t ->> 'mode', '') not in ('keyshare','share','nokeyupdate','update')
			or (t ->> 'rank' = '0') <> (t ->> 'tbl' = 'qorpera_profiles')
			or (t ->> 'tbl' = 'qorpera_profiles' and (t ->> 'mode' <> 'keyshare' or t ->> 'key' <> v_file.profile_id::text))) then
		raise exception 'Folder lock targets are malformed' using errcode = 'XX000'; end if;
	-- Resources and grants are held KEY SHARE at most: a shared lock on the root would starve authority changes.
	if exists (select 1 from jsonb_array_elements(v_targets) t where t ->> 'rank' in ('6','7') and t ->> 'mode' <> 'keyshare') then
		raise exception 'Folder lock targets on resources and grants are key share only' using errcode = 'XX000'; end if;
	if exists (select 1 from jsonb_array_elements(v_targets) t where t ->> 'rank' = '11') then
		v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 0, 'tbl', 'qorpera_profiles',
			'key', v_file.profile_id::text, 'mode', 'keyshare', 'required', true));
	end if;
	perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 0::smallint, 0::smallint);
	perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 1::smallint);
	perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 2::smallint, 2::smallint);
	perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 3::smallint);
	perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 4::smallint, 5::smallint);
	perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 6::smallint);
	perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 7::smallint);$a$,
$b$	select jsonb_agg(to_jsonb(t)) into v_struct_targets
	from public.qorpera_folder_structured_targets(p_environment_id, v_hook_actor, p_units) t;
	if v_actor_kind = 'run' and v_struct_targets is null and not v_has_memory_req
		and coalesce(v_resolved ->> 'wakeKind', '') not in ('routine', 'room') then
		perform 1 from public.qorpera_profile_members
		where profile_id = v_file.profile_id and user_id = (v_resolved ->> 'requesterUserId')::uuid
		for key share;
		if not found then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
		perform 1 from public.qorpera_profile_staff
		where profile_id = v_file.profile_id and staff_agent_id = (v_resolved ->> 'staffAgentId')::uuid
		for key share;
		if not found then
			raise exception 'A row this change set relies on is unavailable' using errcode = '42501';
		end if;
		v_ranks := array[1::smallint, 2::smallint];
	else
		if v_actor_kind = 'member' then
			v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
				'key', v_file.profile_id::text || ':' || v_actor_id::text, 'mode', 'keyshare', 'required', true));
		elsif v_actor_kind = 'run' or (v_actor_kind = 'view' and v_resolved ->> 'kind' = 'staff_agent') then
			v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
				'key', v_file.profile_id::text || ':' || (v_resolved ->> 'requesterUserId'), 'mode', 'keyshare', 'required', true));
		elsif v_actor_kind = 'view' and v_resolved ->> 'kind' = 'member' then
			-- WHY: 20260930446000 activation guard asserts this marker in prosrc
			v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members',
				'key', v_file.profile_id::text || ':' || v_actor_id::text, 'mode', 'keyshare', 'required', true));
		end if;
		if v_struct_targets is not null then
			v_targets := v_targets || v_struct_targets;
		end if;
		if v_has_memory_req then
			-- WHY: 20260930110000 and 20260930441000 activation guards assert these markers in prosrc
			v_targets := v_targets || public.qorpera_folder_memory_targets(p_environment_id, p_operation_key);
			v_targets := v_targets || public.qorpera_memory_message_erase_targets(p_environment_id, p_operation_key);
		end if;
		if exists (select 1 from jsonb_array_elements(v_targets) t
			where jsonb_typeof(t) <> 'object' or coalesce(t ->> 'rank', '') !~ '^([0-9]|11)$' or t ->> 'tbl' is null or t ->> 'key' is null
				or (t ->> 'rank' = '11') <> (t ->> 'tbl' = 'qorpera_shared_sessions')
				or (t ->> 'rank' = '11' and (t ->> 'mode' not in ('update','share')
					or coalesce(t ->> 'key', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
				or coalesce(t ->> 'mode', '') not in ('keyshare','share','nokeyupdate','update')
				or (t ->> 'rank' = '0') <> (t ->> 'tbl' = 'qorpera_profiles')
				or (t ->> 'tbl' = 'qorpera_profiles' and (t ->> 'mode' <> 'keyshare' or t ->> 'key' <> v_file.profile_id::text))) then
			raise exception 'Folder lock targets are malformed' using errcode = 'XX000';
		end if;
		select coalesce(bool_or(t ->> 'rank' in ('6','7') and t ->> 'mode' <> 'keyshare'), false),
			coalesce(array_agg(distinct (t ->> 'rank')::smallint), '{}')
		into v_bad_67, v_ranks
		from jsonb_array_elements(v_targets) t;
		if v_bad_67 then
			raise exception 'Folder lock targets on resources and grants are key share only' using errcode = 'XX000';
		end if;
		if 11::smallint = any (v_ranks) then
			v_targets := v_targets || jsonb_build_array(jsonb_build_object('rank', 0, 'tbl', 'qorpera_profiles',
				'key', v_file.profile_id::text, 'mode', 'keyshare', 'required', true));
			if not (0::smallint = any (v_ranks)) then v_ranks := array_append(v_ranks, 0::smallint); end if;
		end if;
		if 0::smallint = any (v_ranks) then
			perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 0::smallint, 0::smallint); end if;
		if 1::smallint = any (v_ranks) then
			perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 1::smallint); end if;
		if 2::smallint = any (v_ranks) then
			perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 2::smallint, 2::smallint); end if;
		if 3::smallint = any (v_ranks) then
			perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 3::smallint); end if;
		if 4::smallint = any (v_ranks) or 5::smallint = any (v_ranks) then
			perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 4::smallint, 5::smallint); end if;
		if 6::smallint = any (v_ranks) then
			perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 6::smallint); end if;
		if 7::smallint = any (v_ranks) then
			perform public.qorpera_folder_lock_commit_rank(p_environment_id, v_targets, 7::smallint); end if;
	end if;$b$,

$a$	v_change_set_sha := public.qorpera_folder_change_set_sha256(p_units);$a$,
$b$	if p_review_id is not null then
		v_change_set_sha := public.qorpera_folder_change_set_sha256(p_units);
	end if;$b$,

$a$	perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 8::smallint, 9::smallint);$a$,
$b$	if 8::smallint = any (v_ranks) or 9::smallint = any (v_ranks) then
		perform public.qorpera_folder_structured_lock(p_environment_id, v_targets, 8::smallint, 9::smallint); end if;$b$,

$a$	perform public.qorpera_memory_run_generations_lock(p_environment_id, p_operation_key);$a$,
$b$	if v_has_memory_req then
		perform public.qorpera_memory_run_generations_lock(p_environment_id, p_operation_key);
	end if;$b$,

$a$	perform public.qorpera_folder_lock_sessions(p_environment_id, v_targets);$a$,
$b$	if 11::smallint = any (v_ranks) then
		perform public.qorpera_folder_lock_sessions(p_environment_id, v_targets);
	end if;$b$,

$a$	perform public.qorpera_memory_message_erase_hook(p_environment_id, p_operation_key, p_units);$a$,
$b$	if v_has_memory_req then
		perform public.qorpera_memory_message_erase_hook(p_environment_id, p_operation_key, p_units);
	end if;$b$,

$a$	if cardinality(v_lock_keys) > 0 then
		for v_sub in
			with req as ($a$,
$b$	if cardinality(v_lock_keys) > 0 and cardinality(v_lock_keys) <= 16 then
		for v_lock_i in 1 .. cardinality(v_lock_keys) loop
			v_lock_sha := extensions.digest(v_lock_keys[v_lock_i], 'sha256');
			if v_lock_modes[v_lock_i] = 'update' then
				perform 1 from public.qorpera_folder_entries where environment_id = p_environment_id and key_sha256 = v_lock_sha for update;
			else
				perform 1 from public.qorpera_folder_entries where environment_id = p_environment_id and key_sha256 = v_lock_sha for key share;
			end if;
			if not found then
				if public.qorpera_folder_lock_path(p_environment_id, v_lock_paths[v_lock_i], v_lock_modes[v_lock_i]) then
					v_claims := array_append(v_claims, v_lock_keys[v_lock_i]);
				end if;
			end if;
		end loop;
	elsif cardinality(v_lock_keys) > 16 then
		for v_sub in
			with req as ($b$,

$a$	select coalesce(array_agg(s.sha256), '{}') into v_objects from (
		select o.sha256 from public.qorpera_profile_objects o
		where o.profile_id = v_file.profile_id
			and o.sha256 in (select public.qorpera_folder_unit_objects(p_environment_id, v_file.profile_id, p_units))
		order by o.sha256 collate "C" for key share) s;$a$,
$b$	if v_has_object_op then
		select coalesce(array_agg(s.sha256), '{}') into v_objects from (
			select o.sha256 from public.qorpera_profile_objects o
			where o.profile_id = v_file.profile_id
				and o.sha256 in (select public.qorpera_folder_unit_objects(p_environment_id, v_file.profile_id, p_units))
			order by o.sha256 collate "C" for key share) s;$b$,

$a$	select coalesce(array_agg(s.sha256 order by s.sha256 collate "C"), '{}') into v_objects from unnest(v_objects) s(sha256)
	where not public.qorpera_folder_object_marked(v_file.profile_id, s.sha256);$a$,
$b$		if cardinality(v_objects) > 0 then
			select coalesce(array_agg(s.sha256 order by s.sha256 collate "C"), '{}') into v_objects from unnest(v_objects) s(sha256)
			where not public.qorpera_folder_object_marked(v_file.profile_id, s.sha256);
		end if;
	else
		v_objects := '{}'::text[];
	end if;$b$,

$a$	with write_units as materialized ($a$,
$b$	if v_has_write then
	with write_units as materialized ($b$,

$a$	left join readable_manifests rm on rm.manifest_sha256 = p.manifest_sha256;$a$,
$b$	left join readable_manifests rm on rm.manifest_sha256 = p.manifest_sha256;
	end if;$b$,

$a$		if v_ok and (public.qorpera_folder_path_reserved(coalesce(v_to_key, v_key))
			or (v_op in ('move','copy') and exists (select 1 from public.qorpera_folder_entries e
				where e.environment_id = p_environment_id and e.kind <> 'claim'
					and e.key_text like public.qorpera_folder_under(v_key)
					and public.qorpera_folder_path_reserved(v_to_key || substr(e.key_text, char_length(v_key) + 1))))
			or (v_op = 'new_folder' and exists (select 1 from jsonb_array_elements(v_unit -> 'contents') c
				where public.qorpera_folder_path_reserved(public.qorpera_folder_key(v_path || '/' || (c.value ->> 'path')))))
			-- 20260930446100 (step 5b): a folder moved or copied out of code/ takes no name only code/ holds ('%', ':', a
			-- device name), each descendant spelled as it will be stored (qorpera_folder_apply_unit).
			or (v_op in ('move','copy') and v_row.kind = 'folder'
				and split_part(v_key, '/', 1) = 'code' and split_part(v_to_key, '/', 1) <> 'code'
				and exists (select 1 from public.qorpera_folder_entries e
					where e.environment_id = p_environment_id and e.kind <> 'claim'
						and e.key_text like public.qorpera_folder_under(v_key)
						and not public.qorpera_company_path_valid(v_eff_to || substr(e.path, char_length(v_row.path) + 1))))) then
			v_ok := false; v_reason := 'reserved';
		end if;$a$,
$b$		if v_ok then
			if public.qorpera_folder_path_reserved(coalesce(v_to_key, v_key)) then
				v_ok := false; v_reason := 'reserved';
			elsif v_op in ('move','copy') then
				if exists (select 1 from public.qorpera_folder_entries e
					where e.environment_id = p_environment_id and e.kind <> 'claim'
						and e.key_text like public.qorpera_folder_under(v_key)
						and public.qorpera_folder_path_reserved(v_to_key || substr(e.key_text, char_length(v_key) + 1))) then
					v_ok := false; v_reason := 'reserved';
				elsif v_row.kind = 'folder' and split_part(v_key, '/', 1) = 'code' and split_part(v_to_key, '/', 1) <> 'code' then
					-- WHY: 20260930446100 activation guard asserts this marker in prosrc
					if exists (select 1 from public.qorpera_folder_entries e
						where e.environment_id = p_environment_id and e.kind <> 'claim'
							and e.key_text like public.qorpera_folder_under(v_key)
							and not public.qorpera_company_path_valid(v_eff_to || substr(e.path, char_length(v_row.path) + 1))) then
						v_ok := false; v_reason := 'reserved';
					end if;
				end if;
			elsif v_op = 'new_folder' then
				if exists (select 1 from jsonb_array_elements(v_unit -> 'contents') c
					where public.qorpera_folder_path_reserved(public.qorpera_folder_key(v_path || '/' || (c.value ->> 'path')))) then
					v_ok := false; v_reason := 'reserved';
				end if;
			end if;
		end if;$b$,

$a$		v_unit_credits := array(select c from jsonb_array_elements_text(coalesce(v_unit -> 'credits', '[]'::jsonb)) c
			where c <> all (v_home_skipped)); -- 20260930754000
		if v_ok and exists (select 1 from unnest(v_unit_credits) c(id) where not v_credits ? c.id) then
			v_ok := false; v_reason := 'command_ended';
		elsif v_ok and exists (select 1 from unnest(v_unit_credits) c(id)
			where not coalesce((v_credits -> c.id ->> 'stands')::boolean, false)) then
			v_ok := false; v_reason := 'denied';
		end if;$a$,
$b$		if v_credits_unit is not null and v_unit ? 'credits' then
			-- WHY: 20260930754000 preserves prior migration marker in prosrc
			v_unit_credits := array(select c from jsonb_array_elements_text(v_unit -> 'credits') c
				where c <> all (v_home_skipped));
			if v_ok and cardinality(v_unit_credits) > 0 then
				if exists (select 1 from unnest(v_unit_credits) c(id) where not v_credits ? c.id) then
					v_ok := false; v_reason := 'command_ended';
				elsif exists (select 1 from unnest(v_unit_credits) c(id)
					where not coalesce((v_credits -> c.id ->> 'stands')::boolean, false)) then
					v_ok := false; v_reason := 'denied';
				end if;
			end if;
		else
			v_unit_credits := '{}'::text[];
		end if;$b$,

$a$		if v_ok and v_actor_kind = 'view' and v_view.kind = 'coding_session' and exists (
			select 1 from public.qorpera_coding_sessions cs
			where cs.worker_id = v_view.worker_id and cs.workspace_kind <> 'git_repo'
		) then
			v_ok := false; v_reason := 'denied';
		end if;$a$,
$b$		if v_ok and v_actor_kind = 'view' and v_view.kind = 'coding_session' then
			if exists (
				select 1 from public.qorpera_coding_sessions cs
				where cs.worker_id = v_view.worker_id and cs.workspace_kind <> 'git_repo'
			) then
				v_ok := false; v_reason := 'denied';
			end if;
		end if;$b$,

$a$		if v_ok and v_actor_kind in ('member','run','view') and not (v_actor_kind = 'run'
			and public.qorpera_memory_run_log_admits(p_environment_id, p_operation_key, v_auth_actor, v_op, v_path, v_unit)) then$a$,
$b$		if v_ok and v_actor_kind in ('member','run','view') and not (v_actor_kind = 'run' and v_has_memory_req
			and public.qorpera_memory_run_log_admits(p_environment_id, p_operation_key, v_auth_actor, v_op, v_path, v_unit)) then$b$,

$a$		if v_ok and (octet_length(coalesce(v_eff_to, v_eff_path)) > 4096
			or octet_length(v_eff_to) - octet_length(v_row.path) + v_longest_path > 4096
			or octet_length(v_to_key) - octet_length(v_key) + v_longest_key > c_key_bound
			or (v_op = 'new_folder' and exists (select 1 from public.qorpera_folder_spelled_contents(v_eff_path, v_unit -> 'contents') c
				where octet_length(c.path) > 4096 or octet_length(public.qorpera_folder_key(c.path)) > c_key_bound))) then
			v_ok := false; v_reason := 'too_long';
		end if;$a$,
$b$		if v_ok then
			if octet_length(coalesce(v_eff_to, v_eff_path)) > 4096
				or octet_length(v_eff_to) - octet_length(v_row.path) + v_longest_path > 4096
				or octet_length(v_to_key) - octet_length(v_key) + v_longest_key > c_key_bound then
				v_ok := false; v_reason := 'too_long';
			elsif v_op = 'new_folder' then
				if exists (select 1 from public.qorpera_folder_spelled_contents(v_eff_path, v_unit -> 'contents') c
					where octet_length(c.path) > 4096 or octet_length(public.qorpera_folder_key(c.path)) > c_key_bound) then
					v_ok := false; v_reason := 'too_long';
				end if;
			end if;
		end if;$b$,

$a$		elsif v_ok then
			v_version := public.qorpera_folder_apply_unit(p_environment_id, v_commit_id, v_no, v_op, v_eff_path, v_eff_to, v_unit);
			perform public.qorpera_folder_structured_apply(p_environment_id, v_commit_id, v_no, v_unit, v_eff_path, v_eff_to);
			v_saved := v_saved + 1;
		end if;$a$,
$b$		elsif v_ok then
			v_version := public.qorpera_folder_apply_unit(p_environment_id, v_commit_id, v_no, v_op, v_eff_path, v_eff_to, v_unit);
			v_unit_is_os := v_key = 'qorperaos' or starts_with(v_key, 'qorperaos/')
				or (v_to_key is not null and (v_to_key = 'qorperaos' or starts_with(v_to_key, 'qorperaos/')))
				or (v_unit ? 'structured');
			if v_unit_is_os then
				perform public.qorpera_folder_structured_apply(p_environment_id, v_commit_id, v_no, v_unit, v_eff_path, v_eff_to);
				v_needs_structured_verify := true;
			end if;
			v_saved := v_saved + 1;
		end if;$b$,

$a$	perform public.qorpera_folder_structured_verify(p_environment_id, v_commit_id);$a$,
$b$	if v_needs_structured_verify then
		perform public.qorpera_folder_structured_verify(p_environment_id, v_commit_id);
	end if;$b$,

$a$	if v_actor_kind <> 'platform' and v_resolved ->> 'kind' is distinct from 'platform' -- 20260930446000
		and exists (select 1 from public.qorpera_folder_journal j
		where j.environment_id = p_environment_id and j.seq > v_decided_as_of and j.seq < v_seq and j.kind = 'authority'
			and (j.authority ->> 'narrowing')::boolean) then$a$,
$b$	if v_actor_kind <> 'platform' and v_resolved ->> 'kind' is distinct from 'platform'
		and v_seq > v_decided_as_of + 1 then
		if exists (select 1 from public.qorpera_folder_journal j
		where j.environment_id = p_environment_id and j.seq > v_decided_as_of and j.seq < v_seq and j.kind = 'authority'
			and (j.authority ->> 'narrowing')::boolean) then$b$,

$a$		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC01', 'message', 'Company folder authority changed',
			'details', 'folder_authority_changed', 'hint', null)::text, detail = '{"status":409,"headers":{}}';
	end if;$a$,
$b$		raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC01', 'message', 'Company folder authority changed',
			'details', 'folder_authority_changed', 'hint', null)::text, detail = '{"status":409,"headers":{}}';
		end if;
	end if;$b$
]);

do $$
declare v_bad text;
begin
	select string_agg(p.oid::regprocedure::text, ', ') into v_bad
	from fc_perf_before b
	join pg_proc p on p.oid = b.oid
	where (to_jsonb(p) - array['prosrc','prolang','provolatile','probin']) is distinct from b.fields;
	if v_bad is not null then
		raise exception '20260930963000 changed function metadata for: %', v_bad;
	end if;
end $$;

drop table pg_temp.fc_perf_before;
