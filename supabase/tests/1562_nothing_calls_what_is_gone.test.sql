begin;
create temporary table accepted(caller text, name text, reason text not null check (reason <> ''), primary key (caller, name)) on commit drop;

create function pg_temp.gone() returns text language plpgsql as $$
declare v_texts jsonb; v_gone text;
begin
	select jsonb_agg(jsonb_build_array(proc.oid::regprocedure::text, proc.prosrc)) into v_texts
	from pg_catalog.pg_proc as proc join pg_catalog.pg_namespace as schema on schema.oid = proc.pronamespace
	where schema.nspname !~ '^pg_' and schema.nspname not in ('information_schema', 'extensions');
	if to_regclass('cron.job') is not null then
		execute $cron$select $1 || coalesce(jsonb_agg(jsonb_build_array('timed job ' || coalesce(jobname, jobid::text), command)), '[]') from cron.job$cron$ into v_texts using v_texts;
	end if;
	select string_agg(distinct format('%s names %s', named.caller, named.name), ', ' order by format('%s names %s', named.caller, named.name)) into v_gone
	from (
		select one ->> 0 as caller, said[1] as name from jsonb_array_elements(v_texts) as one
			cross join lateral regexp_matches(regexp_replace(regexp_replace(one ->> 1, '(^|\s)--[^\n]*', ' ', 'g'), '(^|\s)/\*.*?\*/', ' ', 'g'), '\mpublic\.(qorpera_[a-z0-9_]+)', 'g') as said
	) as named
	where not exists (select 1 from pg_catalog.pg_proc where proname = named.name and pronamespace = 'public'::regnamespace)
		and not exists (select 1 from pg_catalog.pg_class where relname = named.name and relnamespace = 'public'::regnamespace)
		and not exists (select 1 from pg_catalog.pg_type where typname = named.name and typnamespace = 'public'::regnamespace)
		and not exists (select 1 from accepted where accepted.caller = named.caller and accepted.name = named.name);
	return v_gone;
end $$;

do $$
begin
	if pg_temp.gone() is not null then
		raise exception 'PostgreSQL does not look into a function when what it calls is dropped, and the call fails only when it is made: %', pg_temp.gone()
			using hint = 'Keep what is called, or change the caller. Where the name is no call, list it in "accepted" in 1562 with the reason.';
	end if;
end $$;

create function public.qorpera_dropped() returns void language sql as 'select';
create table public.qorpera_dropped_rows();
do $$
begin
	execute format('create function public.qorpera_calls_it() returns trigger language plpgsql as %L', concat_ws(E'\n', 'begin',
		'-' || '- once public.qorpera_never_was()', '/' || E'* nor\npublic.qorpera_never_was_either */',
		'perform ''--'' || public.qorpera_dropped()::text;', 'perform 1 from public.qorpera_dropped_rows;', 'return null;', 'end'));
end $$;
do $$
begin
	if to_regclass('cron.job') is null then
		create schema cron;
		create table cron.job(jobid bigint, jobname text, command text);
		insert into cron.job values (1, 'trial', 'select public.qorpera_dropped()');
	end if;
	if pg_temp.gone() is not null then raise exception 'What is there is not gone: %', pg_temp.gone(); end if;
end $$;
drop function public.qorpera_dropped();
drop table public.qorpera_dropped_rows;
do $$
declare v_timed text := case when exists (select 1 from cron.job where jobname = 'trial') then ', timed job trial names qorpera_dropped' else '' end;
begin
	if pg_temp.gone() is distinct from 'qorpera_calls_it() names qorpera_dropped, qorpera_calls_it() names qorpera_dropped_rows' || v_timed then
		raise exception 'A call of what was dropped is found: %', coalesce(pg_temp.gone(), 'nothing'); end if;
	insert into accepted values ('qorpera_calls_it()', 'qorpera_dropped', 'a trial');
	if pg_temp.gone() is distinct from 'qorpera_calls_it() names qorpera_dropped_rows' || v_timed then
		raise exception 'What is accepted is not named: %', coalesce(pg_temp.gone(), 'nothing'); end if;
end $$;
rollback;
