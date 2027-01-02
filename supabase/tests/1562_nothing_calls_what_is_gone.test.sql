begin;
create function pg_temp.gone() returns text language sql as $$
	select string_agg(distinct format('%s names %s', caller, name), ', ' order by format('%s names %s', caller, name)) from (
		select proc.oid::regprocedure::text as caller, said[1] as name
		from pg_catalog.pg_proc as proc join pg_catalog.pg_namespace as schema on schema.oid = proc.pronamespace
			cross join lateral regexp_matches(regexp_replace(proc.prosrc, '--[^\n]*', '', 'g'), '\mpublic\.(qorpera_[a-z0-9_]+)', 'g') as said
		where schema.nspname !~ '^pg_(?!temp)' and schema.nspname not in ('information_schema', 'extensions') and proc.proname <> 'gone'
	) as named
	where not exists (select 1 from pg_catalog.pg_proc where proname = name and pronamespace = 'public'::regnamespace)
		and not exists (select 1 from pg_catalog.pg_class where relname = name and relnamespace = 'public'::regnamespace)
		and not exists (select 1 from pg_catalog.pg_type where typname = name and typnamespace = 'public'::regnamespace)
$$;

do $$
begin
	if pg_temp.gone() is not null then
		raise exception 'PostgreSQL does not look into a function when what it calls is dropped, and the call fails only when it is made: %', pg_temp.gone();
	end if;
end $$;

create function public.qorpera_dropped() returns void language sql as 'select';
create table public.qorpera_dropped_rows();
create function public.qorpera_calls_it() returns trigger language plpgsql as $$
begin
	perform public.qorpera_dropped();
	perform 1 from public.qorpera_dropped_rows;
	return null;
end $$;
do $$ begin if pg_temp.gone() is not null then raise exception 'What is there is not gone: %', pg_temp.gone(); end if; end $$;
drop function public.qorpera_dropped();
drop table public.qorpera_dropped_rows;
do $$
begin
	if pg_temp.gone() is distinct from 'qorpera_calls_it() names qorpera_dropped, qorpera_calls_it() names qorpera_dropped_rows' then
		raise exception 'A call of what was dropped is found: %', coalesce(pg_temp.gone(), 'nothing');
	end if;
end $$;
rollback;
