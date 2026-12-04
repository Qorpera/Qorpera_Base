set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])') is null
		or to_regprocedure('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)') is null
		or to_regprocedure('public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)') is null then
		raise exception '20260930951000 requires the coding session and surface migrations first';
	end if;
	if pg_get_functiondef('public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure)
		not like '%CODING_COMPLETION_REFUSED%' then
		raise exception '20260930951000 requires 20260930949000_coding_turn_file_list_bound first';
	end if;
	if to_regprocedure('public.qorpera_surface_coding_failure_words(text,text)') is not null then
		raise exception '20260930951000_coding_track_failure_plain_words is already applied';
	end if;
end $$;

create function public.qorpera_surface_coding_failure_words(p_reason text, p_summary text)
returns text
language sql immutable
set search_path = ''
as $$
	select coalesce(nullif(btrim(case
		when p_reason = 'executor-lease-expired' then
			'Qorpera lost contact with the assistant while it was working, so the work stopped. What it had done is kept.'
			|| coalesce(' Before it stopped, it asked: '
				|| nullif(btrim(substring(p_summary from ' Before it stopped, the session asked: (.*)$')), ''), '')
		when p_reason like 'login\_%' then split_part(p_summary, ' The turn''s own report: ', 1)
		when p_summary like 'The coding turn did not finish:%' then
			'The assistant stopped before it finished. What it had done is kept.'
		else regexp_replace(p_summary, '\s*\[code=[A-Za-z0-9_.:-]{0,200}\]?\s*$', '')
	end), ''), 'The assistant stopped before it finished.')
$$;

revoke all on function public.qorpera_surface_coding_failure_words(text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create temp table ctfpw_before as
select oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc p
where p.oid = any(array[
	'public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure,
	'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure
]);

create function pg_temp.ctfpw_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930951000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.ctfpw_patch(
	'public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure,
	array[
$old$			'failed',
			p_summary,$old$,
$new$			'failed',
			public.qorpera_surface_coding_failure_words(p_worker.result ->> 'reason', p_summary),$new$
	]
);

select pg_temp.ctfpw_patch(target, array[
	$old$'Worker lease expired; automatically retrying session turn.'$old$,
	$new$'Qorpera lost contact with the assistant. It is trying again.'$new$,
	$old$'Session timed out after worker retry. Reply to retry.'$old$,
	$new$'Qorpera lost contact with the assistant, so the work stopped. Reply to try again.'$new$
])
from unnest(array[
	'public.qorpera_surface_expire_coding_sessions(timestamptz,integer)'::regprocedure,
	'public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)'::regprocedure
]) as target;

do $$
declare
	v_bad text;
begin
	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join ctfpw_before as b on b.oid = p.oid
	where b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930951000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.ctfpw_patch(regprocedure, text[]);
drop table ctfpw_before;
