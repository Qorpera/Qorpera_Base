set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)') is null
		or to_regprocedure('public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])') is null
		or to_regprocedure('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)') is null then
		raise exception '20260930949000 requires the coding session and surface migrations first';
	end if;
	if pg_get_functiondef('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure)
		like '%CODING_COMPLETION_REFUSED%' then
		raise exception '20260930949000_coding_turn_file_list_bound is already applied';
	end if;
end $$;

create temp table ctflb_before as
select oid, to_jsonb(p) - 'prosrc' as fields
from pg_proc p
where p.oid = any(array[
	'public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)'::regprocedure,
	'public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure,
	'public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure
]);

create function pg_temp.ctflb_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930949000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.ctflb_patch(
	'public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)'::regprocedure,
	array[
$old$					jsonb_typeof(p_artifacts -> 0 -> 'affectedPaths') <> 'array'
					or jsonb_array_length(p_artifacts -> 0 -> 'affectedPaths') > 500
					or exists (
						select 1
						from jsonb_array_elements(p_artifacts -> 0 -> 'affectedPaths') ap
						where jsonb_typeof(ap) <> 'string'
							or char_length(ap #>> '{}') not between 1 and 512
					)$old$,
$new$					jsonb_typeof(p_artifacts -> 0 -> 'affectedPaths') <> 'array'
					or exists (
						select 1
						from jsonb_array_elements(p_artifacts -> 0 -> 'affectedPaths') ap
						where jsonb_typeof(ap) <> 'string'
					)$new$,
$old$then jsonb_build_object('staged', p_artifacts -> 0)$old$,
$new$then jsonb_build_object('staged', (p_artifacts -> 0) - 'affectedPaths')$new$,
$old$artifacts = coalesce(p_artifacts, artifacts),$old$,
$new$artifacts = case when p_artifacts is null then artifacts else jsonb_build_array((p_artifacts -> 0) - 'affectedPaths') end,$new$
	]
);

select pg_temp.ctflb_patch(
	'public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure,
	array[
$old$	elsif v_job.id is not null and v_code ~ '^[A-Z0-9_]{1,42}(:[A-Z0-9_]{1,42})?$'$old$,
$new$	elsif p_summary ~ '\[code=CODING_COMPLETION_REFUSED\]\s*$' then
		v_code := 'CODING_COMPLETION_REFUSED';
		v_report := coalesce(nullif(regexp_replace(p_summary, '\s*\[code=CODING_COMPLETION_REFUSED\]\s*$', ''), ''), p_summary);
	elsif v_job.id is not null and v_code ~ '^[A-Z0-9_]{1,42}(:[A-Z0-9_]{1,42})?$'$new$
	]
);

select pg_temp.ctflb_patch(
	'public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])'::regprocedure,
	array[
$old$	else
		perform public.qorpera_surface_complete_session_turn(
			v_surf_session.id,
			'failed',$old$,
$new$	else
		if p_worker.result ->> 'reason' = 'CODING_COMPLETION_REFUSED' then
			update public.qorpera_surface_sessions
			set retry_count = greatest(retry_count, 1)
			where id = v_surf_session.id;
		end if;
		perform public.qorpera_surface_complete_session_turn(
			v_surf_session.id,
			'failed',$new$
	]
);

do $$
declare
	v_bad text;
begin
	select string_agg(p.oid::regprocedure::text, ', ')
	into v_bad
	from pg_proc as p
	join ctflb_before as b on b.oid = p.oid
	where b.fields is distinct from (to_jsonb(p) - 'prosrc');
	if v_bad is not null then
		raise exception '20260930949000 changed function metadata on: %', v_bad;
	end if;
end $$;

drop function pg_temp.ctflb_patch(regprocedure, text[]);
drop table ctflb_before;
