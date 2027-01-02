-- @fixture 883_folder_core_erasure.test.sql until "-- 1. Refusals before anything changes"

create function pg_temp.fe_row(p_id uuid) returns public.qorpera_folder_erasures language sql as $$
	select * from public.qorpera_folder_erasures where id = p_id
$$;
create function pg_temp.fe_hour_later(p_id uuid) returns jsonb language plpgsql as $$
begin
	update public.qorpera_folder_erasures set revisit_at = clock_timestamp() - interval '1 second' where id = p_id and state = 'waiting';
	return public.qorpera_folder_erasure_step(3, 3, 3);
end $$;
create function pg_temp.fe_holds(p_holds boolean, p_id uuid, p_what text) returns void language plpgsql as $$
begin
	if p_holds is not true then raise exception '%: %', p_what, to_jsonb(pg_temp.fe_row(p_id)); end if;
end $$;

do $$
declare v_id uuid; v_other uuid; v_roots jsonb; v_since timestamptz; v_told timestamptz; v_step jsonb;
begin
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.expect(pg_temp.commit(pg_temp.owner(), 'told-save-1', jsonb_build_array(pg_temp.mkdir('docs'), pg_temp.put('docs/f1.md', 'f1'),
		pg_temp.put('docs/f2.md', 'f2'))), 3, 'saved');
	perform pg_temp.expect(pg_temp.commit(pg_temp.owner(), 'told-save-2', jsonb_build_array(pg_temp.del('docs/f1.md'), pg_temp.del('docs/f2.md'))), 2, 'saved');
	v_id := (pg_temp.erase(array['docs/f1.md'], 'told-erase-1') ->> 'erasureId')::uuid;
	v_roots := (pg_temp.fe_row(v_id)).roots;
	update public.qorpera_folder_erasures set roots = '[{"key":"docs/f1.md","cutoffSeq":"broken"}]' where id = v_id;
	for v_try in 1 .. 5 loop
		v_step := pg_temp.fe_hour_later(v_id);
		perform pg_temp.fe_holds(v_step ->> 'error' = '22P02' and (pg_temp.fe_row(v_id)).state = 'waiting' and (pg_temp.fe_row(v_id)).failures = v_try,
			v_id, 'failure ' || v_try || ' is counted');
		v_since := coalesce(v_since, (pg_temp.fe_row(v_id)).failing_since);
		perform pg_temp.fe_holds((pg_temp.fe_row(v_id)).failing_since = v_since and ((pg_temp.fe_row(v_id)).fault_told_at is not null) = (v_try >= 3)
			and (v_try < 4 or (pg_temp.fe_row(v_id)).fault_told_at = v_told), v_id, 'told at the third failure, not at every one, here ' || v_try);
		v_told := (pg_temp.fe_row(v_id)).fault_told_at;
	end loop;
	update public.qorpera_folder_erasures set fault_told_at = fault_told_at - interval '1 day' where id = v_id;
	perform pg_temp.fe_hour_later(v_id);
	perform pg_temp.fe_holds((pg_temp.fe_row(v_id)).failures = 6 and (pg_temp.fe_row(v_id)).fault_told_at > v_told, v_id, 'the next day it is told again');

	v_other := (pg_temp.erase(array['docs/f2.md'], 'told-erase-2') ->> 'erasureId')::uuid;
	perform pg_temp.drain(v_other);
	perform pg_temp.fe_holds(pg_temp.versions_at('docs/f2.md') = 0 and (pg_temp.fe_row(v_other)).failures = 0 and (pg_temp.fe_row(v_other)).last_error is null,
		v_other, 'another erasure goes on meanwhile');

	update public.qorpera_folder_erasures set roots = v_roots, revisit_at = clock_timestamp() - interval '1 second' where id = v_id;
	perform public.qorpera_folder_erasure_step(3, 3, 3);
	perform pg_temp.fe_holds((pg_temp.fe_row(v_id)).failures = 0 and (pg_temp.fe_row(v_id)).failing_since is null and (pg_temp.fe_row(v_id)).fault_told_at is null
		and (pg_temp.fe_row(v_id)).last_error is null, v_id, 'a step that goes through begins the count again');
	perform pg_temp.drain(v_id);
	perform pg_temp.fe_holds(pg_temp.versions_at('docs/f1.md') = 0 and (pg_temp.fe_row(v_id)).bytes_pending and (pg_temp.fe_row(v_id)).last_error is null,
		v_id, 'and only the bytes are left, for the garbage collection');
end $$;

do $$
declare v_step constant text := (select prosrc from pg_catalog.pg_proc where oid = 'public.qorpera_folder_erasure_step(integer,integer,integer)'::regprocedure);
begin
	if v_step !~ 'fault_told_at = clock_timestamp\(\) where id = v_erasure\.id;\s+raise warning ''qorpera_folder_erasures: erasure % of company % failed % times in a row since %: %''' then
		raise exception 'The line for the operator is not where the telling is noted'; end if;
end $$;

rollback;
